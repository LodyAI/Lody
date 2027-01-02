import { useReferralPolicyRefresh } from '@/hooks/use-referral-policy-refresh';
import { REFERRAL_ERROR_KEYS } from '@/lib/referral-attribution';
import { ConvexError } from 'convex/values';
import { createFileRoute, Navigate, useNavigate } from '@tanstack/react-router';
import { useCallback, useState, useEffect, useRef } from 'react';
import type { PlatformE2eeWorkspaces } from '@lody/platform';
import { useCloudAction, usePlatform, usePlatformSession } from '@lody/platform/react';
import { useAtomValue, useSetAtom } from 'jotai';
import type { E2eeWorkspaceCreateResult } from '@lody/cloud-api';
import type { WorkspaceId } from '@lody/shared';
import { setWorkspaceContextAtom } from '@/atoms/workspace-context';
import { cacheWorkspaceInfo } from '@/lib/local-storage-cache';
import { e2eeWorkspaceCreationFeatureEnabledAtom } from '@/atoms/settings';
import { E2eeWorkspaceCreationOption } from '@/components/pages/e2ee-workspace-creation-option';
import { E2eeRecoverySetup } from '@/components/e2ee-recovery-setup';
import { E2eeStepPage } from '@/components/e2ee/e2ee-step-page';
import { E2eeSavedCreationRequests } from '@/components/e2ee/e2ee-saved-creation-requests';
import { lacksWasmCrypto } from '@/lib/lacks-wasm-crypto';
import { isWasmUnavailableError } from '@/lib/e2ee-control-failure';
import {
  createPreparedE2eeWorkspace,
  deleteSavedE2eeCreation,
  E2eeCreationDeleteError,
  e2eeCreateRefusalMessageKey,
  e2eeCreateRefusalReasonKey,
  e2eeCreationAvailability,
  e2eeCreationErrorCode,
  isE2eeCreationNotEnabled,
  keepSameRequestLists,
  reconcilePendingE2eeWorkspaces,
  type PendingE2eeRequestLists,
} from '@/lib/create-e2ee-workspace';
import {
  clearPendingE2eeWorkspace,
  isPendingE2eeCreationStorageKey,
  listPendingE2eeWorkspacesByArchive,
  savePendingE2eeWorkspace,
  setPendingE2eeWorkspaceArchived,
  type PendingE2eeWorkspace,
} from '@/lib/e2ee-workspace-storage';
import { isE2eeActionTimeoutError } from '../../providers/cloud-e2ee-workspaces';
import { isLocalStorageFailure, localStorageFailureKey } from '../../lib/e2ee-actionable-failure';
import { cloudOperations } from '@/lib/cloud-api-operations';
import { useCloudQuery } from '@lody/platform/react';
import { useTranslation } from 'react-i18next';
import { usePostHog } from '@/lib/posthog-context';
import { CreateWorkspacePage } from '@/components/pages/create-workspace-page';
import { useCheckoutReferralOffer } from '@/components/settings/use-checkout-referral-offer';
import { isLocalWorkspaceId } from '@lody/shared/platform-kind';
import { localWorkspacesSupported } from '@/lib/app-composition';
import { startLocalWorkspaceMove } from '@/components/local-workspaces/start-move';
import { useLocalWorkspaceListing } from '../../providers/local-platform-provider';
import { useOrganization } from '../../hooks/useOrganization';
import { useWorkspaceSlugField } from '../../hooks/useWorkspaceSlugField';
import {
  getPreferredOrdinaryWorkspaceSlug,
  getPreferredWorkspaceSlug,
  readPreferredWorkspaceSlug,
  writePreferredWorkspaceSlug,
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
  /** The local workspace whose content the new one receives. */
  moveFrom?: string;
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
      ...(typeof search.moveFrom === 'string' &&
      isLocalWorkspaceId(search.moveFrom) &&
      localWorkspacesSupported()
        ? { moveFrom: search.moveFrom }
        : {}),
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
  const { redirect, allowExisting, moveFrom } = Route.useSearch();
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
      moveFrom={moveFrom}
      sessionCheckFailed={Boolean(error)}
    />
  );
}

function readPendingRequestLists(accountId: string | null): PendingE2eeRequestLists {
  if (!accountId) return { active: [], archived: [] };
  try {
    return listPendingE2eeWorkspacesByArchive(localStorage, accountId);
  } catch {
    return { active: [], archived: [] };
  }
}

function CreateWorkspaceAuthed({
  redirect,
  allowExisting,
  moveFrom,
  sessionCheckFailed,
}: {
  redirect?: string;
  allowExisting?: boolean;
  moveFrom?: string;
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
  // Moving a local workspace always offers encryption, and proposes it.
  const creationEnabled =
    useAtomValue(e2eeWorkspaceCreationFeatureEnabledAtom) || moveFrom !== undefined;
  const [encryptedChoice, setEncrypted] = useState<boolean | null>(null);
  const submitInFlight = useRef<false | 'create' | 'delete'>(false);
  /** One creation can be answered twice: a session check sends it again. */
  const openedCreated = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const userEditedFormRef = useRef(false);
  const lastSubmittedIntentRef = useRef<PendingE2eeWorkspace | null>(null);
  const [pendingLists, setPendingLists] = useState<PendingE2eeRequestLists>(() =>
    readPendingRequestLists(accountId)
  );
  const [resumingRequestId, setResumingRequestId] = useState<string | null>(null);
  const [deletingRequestId, setDeletingRequestId] = useState<string | null>(null);
  const [savedRequestError, setSavedRequestError] = useState<string | null>(null);
  const hidesBillingUi = isMobile || isNativeAppShell();
  const postHog = usePostHog();
  const {
    createOrganization,
    deleteOrganization,
    organizations,
    loading: organizationsLoading,
    activeOrganization,
  } = useOrganization();
  const creationAvailability = useCloudQuery(
    cloudOperations.billing.getWorkspaceCreationAvailability
  );
  const live = {
    hasExistingWorkspaces: Boolean(organizations && organizations.length > 0),
    paidRequired: creationAvailability?.canCreateFree === false,
    requestLists: pendingLists,
  };
  const liveRef = useRef(live);
  liveRef.current = live;
  /** The page as it was when an encrypted creation started. The server lists and counts the
   * workspace before its reply is here, which must neither change this page nor open the
   * workspace ahead of the recovery step. A failure releases it. */
  const [held, setHeld] = useState<Partial<typeof live> | null>(null);
  /** The creations still waiting for a reply; a session check can send one again. The first
   * hold stays in effect until the last of them failed. */
  const holders = useRef(new Set<object>());
  const holdPage = useCallback((page: Partial<typeof live>) => {
    const holder = {};
    holders.current.add(holder);
    setHeld((current) => ({ ...page, ...current }));
    return () => {
      if (holders.current.delete(holder) && holders.current.size === 0) setHeld(null);
    };
  }, []);
  const releasePage = useCallback(() => {
    holders.current.clear();
    setHeld(null);
  }, []);
  /** The person took over the form, so the page follows the account again. */
  const takeOverForm = () => {
    userEditedFormRef.current = true;
    lastSubmittedIntentRef.current = null;
    releasePage();
  };
  const { hasExistingWorkspaces, paidRequired, requestLists } = { ...live, ...held };
  const [lastCreated, setLastCreated] = useState<
    (E2eeWorkspaceCreateResult & { accountId: string | null }) | null
  >(null);
  /** The encrypted workspace this account just created here, while its recovery is open. */
  const created = lastCreated?.accountId === accountId ? lastCreated : null;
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
  const [promoRefreshKey, refreshPromoPolicy] = useState(0);
  const newWorkspacePricing = useCloudQuery(
    cloudOperations.billing.getMyNewWorkspacePricing,
    promoRefreshKey > 0 ? { policyRefreshKey: promoRefreshKey } : {}
  );
  const createPaidWorkspaceCheckout = useCloudAction(
    cloudOperations.billing.createPaidWorkspaceCheckout
  );
  const createCheckoutSession = useCloudAction(cloudOperations.billing.createCheckoutSession);
  const {
    slug: workspaceSlug,
    setSlug: setWorkspaceSlug,
    resetSlug: resetWorkspaceSlug,
    canReset: canResetSlug,
    isChecking: slugChecking,
    isAvailable: slugAvailable,
    error: slugErrorType,
  } = useWorkspaceSlugField(workspaceName);
  // An older server creates encrypted workspaces from free slots only.
  const paidEncryptionUnavailable =
    paidRequired && creationAvailability?.canCreatePaidEncrypted !== true;
  const useEncryption =
    creationEnabled && (encryptedChoice ?? (moveFrom !== undefined && !paidEncryptionUnavailable));
  const movingWorkspace = useLocalWorkspaceListing()?.find((item) => item.workspaceId === moveFrom);
  const suggestedName = movingWorkspace?.directory ? movingWorkspace.name : null;
  useEffect(() => {
    if (suggestedName && !userEditedFormRef.current) setWorkspaceName(suggestedName);
  }, [suggestedName]);
  /** Before the new workspace opens. It offers the move again if this fails. */
  const startMove = useCallback(
    async (workspaceId: string | null | undefined) => {
      if (!moveFrom || !workspaceId) return;
      try {
        await startLocalWorkspaceMove(moveFrom, workspaceId);
      } catch (error) {
        console.error('Failed to start moving the local workspace', error);
      }
    },
    [moveFrom]
  );

  const setWorkspaceContext = useSetAtom(setWorkspaceContextAtom);
  /** Runs once the creation is settled and its request cleared, so leaving or reloading from
   * here can neither lose the workspace nor create it again. */
  const openCreatedWorkspace = useCallback(
    async (
      result:
        | E2eeWorkspaceCreateResult
        | { workspaceId: string; slug: string; checkoutPending: true },
      checkoutUrl?: string | null
    ) => {
      if (openedCreated.current) return;
      openedCreated.current = true;
      await startMove(result.workspaceId);
      if (accountRef.current !== accountId) return;
      // Desktop opens checkout externally and tracks payment on the billing page.
      if (checkoutUrl) {
        const opened = isElectronRenderer() && (await openExternalUrl(checkoutUrl));
        if (accountRef.current !== accountId) return;
        if (!opened) {
          window.location.assign(checkoutUrl);
          return;
        }
      }
      if ('contentMode' in result) {
        // The directory and membership query can lag behind the first chat.
        // On restart HomeRoute needs the selection and RuntimeProvider needs
        // its ID to find the saved proof. Neither hint grants access.
        cacheWorkspaceInfo(result.slug, result.workspaceId, result.name);
        writePreferredWorkspaceSlug(result.slug);
        if (!result.checkoutPending) {
          // Its recovery comes first; that step opens the workspace.
          setLastCreated({ ...result, accountId });
          // Reloading the page of another workspace would ask for one more; open this one.
          if (allowExisting && mounted.current)
            void navigateRef.current({
              to: '/workspace/create',
              search: { redirect: `/${result.slug}/chat` },
              replace: true,
            });
          return;
        }
        setWorkspaceContext({ slug: result.slug, workspaceId: result.workspaceId as WorkspaceId });
      }
      await navigateRef.current({
        to: '/$workspaceName/settings/billing',
        params: { workspaceName: result.slug },
        replace: true,
      });
    },
    [accountId, allowExisting, setWorkspaceContext, startMove]
  );

  const refreshPendingLists = useCallback(() => {
    setPendingLists((previous) =>
      keepSameRequestLists(previous, readPendingRequestLists(accountId))
    );
  }, [accountId]);

  useEffect(() => {
    setCreating(false);
    releasePage();
    openedCreated.current = false;
    setEncrypted(null);
    setResumingRequestId(null);
    setDeletingRequestId(null);
    setSavedRequestError(null);
    userEditedFormRef.current = false;
    lastSubmittedIntentRef.current = null;
    setPendingLists(readPendingRequestLists(accountId));
  }, [accountId, platform.e2eeWorkspaces, releasePage]);

  useEffect(() => {
    refreshPendingLists();
    if (!accountId || typeof window === 'undefined') return undefined;
    const onStorage = (event: StorageEvent) => {
      if (isPendingE2eeCreationStorageKey(event.key)) refreshPendingLists();
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [accountId, refreshPendingLists]);

  // Only recover a submission interrupted by a session check, or auto-resume an active
  // leftover request on a clean E2EE-enabled first-workspace page. Never hijack standard
  // workspace creation, "create another" flows, or requests the user archived/moved past.
  useEffect(() => {
    const port = platform.e2eeWorkspaces;
    if (
      created ||
      !accountId ||
      !accountConfirmed ||
      !isConvexAuthenticated ||
      !port?.prepareCreation
    )
      return undefined;
    const submitted = lastSubmittedIntentRef.current;
    const activeRequests = readPendingRequestLists(accountId).active;
    const matchedSubmitted =
      submitted && submitted.accountId === accountId
        ? activeRequests.find((item) => item.requestId === submitted.requestId)
        : undefined;
    const shouldAutoReconcile =
      !userEditedFormRef.current &&
      (Boolean(matchedSubmitted) ||
        (creationEnabled && !allowExisting && activeRequests.length > 0));
    if (!shouldAutoReconcile) return undefined;
    let active = true;
    const isStillCurrent = () =>
      active &&
      accountRef.current === accountId &&
      !submitInFlight.current &&
      !userEditedFormRef.current &&
      (Boolean(matchedSubmitted) || creationEnabled);
    const task = matchedSubmitted
      ? createPreparedE2eeWorkspace(port, localStorage, matchedSubmitted).catch((err: unknown) => {
          if (err instanceof Error && err.message === 'e2ee_creation_cancelled') return null;
          return null;
        })
      : reconcilePendingE2eeWorkspaces(port, localStorage, accountId, isStillCurrent);
    // The saved requests stay live: they can be archived or deleted meanwhile.
    const { requestLists: _, ...page } = liveRef.current;
    const release = holdPage(page);
    void task.then(async (result) => {
      // A reply that succeeded cleared the saved request: it counts even when it was sent
      // again meanwhile, or nothing could resume it.
      const opens =
        result &&
        mounted.current &&
        accountRef.current === accountId &&
        submitInFlight.current !== 'delete' &&
        !userEditedFormRef.current &&
        // Not when the person submitted or continued another request meanwhile.
        (!lastSubmittedIntentRef.current || lastSubmittedIntentRef.current.slug === result.slug);
      if (!opens) {
        release();
        refreshPendingLists();
        return;
      }
      lastSubmittedIntentRef.current = null;
      setError(null);
      setSavedRequestError(null);
      await openCreatedWorkspace(result).catch((error: unknown) => {
        console.error('Failed to open the recovered workspace', error);
      });
      refreshPendingLists();
    });
    return () => {
      active = false;
    };
  }, [
    accountId,
    accountConfirmed,
    allowExisting,
    created,
    creationEnabled,
    sessionCheckFailed,
    isConvexAuthenticated,
    platform.e2eeWorkspaces,
    refreshPendingLists,
    openCreatedWorkspace,
    holdPage,
  ]);

  const trimmedWorkspaceName = workspaceName.trim();
  const hasSavedRequests = requestLists.active.length > 0 || requestLists.archived.length > 0;
  const matchingPending =
    [...pendingLists.active, ...pendingLists.archived].find(
      (item) => item.name === trimmedWorkspaceName && item.slug === workspaceSlug
    ) ?? null;
  const resumableMatchingPending = useEncryption ? matchingPending : null;
  const e2eeAvailability = e2eeCreationAvailability(resumableMatchingPending, creationAvailability);
  const effectivePaidRequired =
    paidRequired && (!resumableMatchingPending || resumableMatchingPending.paid === true);
  const effectiveSlugChecking = e2eeAvailability.slugCheckApplies ? slugChecking : false;
  const effectiveSlugAvailable = e2eeAvailability.slugCheckApplies
    ? slugAvailable
    : Boolean(workspaceSlug);
  const effectiveSlugErrorType = e2eeAvailability.slugCheckApplies
    ? slugErrorType
    : slugErrorType === 'unavailable'
      ? null
      : slugErrorType;
  // Preview account leads from other devices even without a browser referral code.
  const referral = useCheckoutReferralOffer({ enabled: paidRequired });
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
  const workspaceReturnSlug =
    moveFrom ??
    getPreferredOrdinaryWorkspaceSlug(
      activeOrganization,
      organizations,
      readPreferredWorkspaceSlug()
    );

  /** Workspaces that no saved request is creating: an older request that resumes by itself
   * does not keep the person from them. */
  const listsOnlyOther =
    pendingLists.active.length > 0 &&
    Boolean(organizations?.length) &&
    !organizations?.some(({ slug }) => pendingLists.active.some((item) => item.slug === slug));

  // 检查用户是否已有组织，如果有则重定向
  useEffect(() => {
    if (created) return;
    if (held && (creating || !listsOnlyOther)) return;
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
    created,
    creating,
    listsOnlyOther,
    held,
    organizations,
    organizationsLoading,
    redirect,
    followRedirect,
    navigate,
    missingSlugMessage,
  ]);

  if (created) {
    const openWorkspace = () => {
      // Server create response returns a raw string; brand it for the workspace context atom.
      setWorkspaceContext({ slug: created.slug, workspaceId: created.workspaceId as WorkspaceId });
      void navigate({
        to: '/$workspaceName/chat',
        params: { workspaceName: created.slug },
        replace: true,
      });
    };
    return (
      <E2eeStepPage>
        <E2eeRecoverySetup
          workspaceId={created.workspaceId}
          workspaceName={created.name}
          accountId={accountId}
          onDone={openWorkspace}
          onSkip={openWorkspace}
        />
      </E2eeStepPage>
    );
  }

  if (!formReady || !willRenderCreateForm) {
    return null;
  }

  // Once saved, the new workspace makes its own slug "taken" until navigation. The page of an
  // encrypted one is held as it was, and stays until its recovery step replaces it.
  if (creating && organizationsLoading && !held) return null;

  const formatE2eeCreateError = (err: unknown) => {
    const refusalReasonKey = e2eeCreateRefusalReasonKey(e2eeCreationErrorCode(err), i18n);
    const refusalReason = refusalReasonKey ? t(refusalReasonKey) : undefined;
    return isWasmUnavailableError(err)
      ? t('e2ee.failure.wasmUnavailable.body')
      : isE2eeCreationNotEnabled(err)
        ? t('e2ee.create.notEnabled')
        : isE2eeActionTimeoutError(err)
          ? t('e2ee.create.timeout')
          : isLocalStorageFailure(err)
            ? t(localStorageFailureKey('create'))
            : refusalReason
              ? t(e2eeCreateRefusalMessageKey(e2eeCreationErrorCode(err)), { code: refusalReason })
              : t('e2ee.create.failed');
  };

  /** Nothing when the same request, sent again, was answered and opened meanwhile. */
  const createOnce = (port: PlatformE2eeWorkspaces, request: PendingE2eeWorkspace) =>
    createPreparedE2eeWorkspace(port, localStorage, request).catch((error: unknown) => {
      if (openedCreated.current) return null;
      throw error;
    });

  const handleResumePending = async (pending: PendingE2eeWorkspace) => {
    const port = platform.e2eeWorkspaces;
    if (
      !accountId ||
      !accountConfirmed ||
      !port?.prepareCreation ||
      submitInFlight.current ||
      creating
    )
      return;
    submitInFlight.current = 'create';
    openedCreated.current = false;
    setCreating(true);
    const release = holdPage(live);
    setResumingRequestId(pending.requestId);
    setSavedRequestError(null);
    setError(null);
    userEditedFormRef.current = false;
    lastSubmittedIntentRef.current = pending;
    try {
      const result = await createOnce(port, pending);
      if (!result || accountRef.current !== accountId) return;
      lastSubmittedIntentRef.current = null;
      await openCreatedWorkspace(result);
      refreshPendingLists();
    } catch (err) {
      release();
      refreshPendingLists();
      if (accountRef.current !== accountId) return;
      if (err instanceof Error && err.message === 'e2ee_creation_cancelled') return;
      setSavedRequestError(formatE2eeCreateError(err));
    } finally {
      submitInFlight.current = false;
      if (accountRef.current === accountId) {
        setResumingRequestId(null);
        setCreating(false);
      }
    }
  };

  const handleArchivePending = (pending: PendingE2eeWorkspace, archived: boolean) => {
    setSavedRequestError(null);
    try {
      setPendingE2eeWorkspaceArchived(localStorage, pending, archived);
      refreshPendingLists();
    } catch {
      setSavedRequestError(t('e2ee.create.archiveFailed'));
    }
  };

  const handleDeletePending = async (pending: PendingE2eeWorkspace) => {
    const port = platform.e2eeWorkspaces;
    if (
      !accountId ||
      !accountConfirmed ||
      !port?.prepareCreation ||
      submitInFlight.current ||
      creating
    )
      return;
    submitInFlight.current = 'delete';
    setCreating(true);
    setDeletingRequestId(pending.requestId);
    setSavedRequestError(null);
    setError(null);
    try {
      await deleteSavedE2eeCreation({
        port,
        storage: localStorage,
        pending,
        deleteWorkspace: (workspaceId) => deleteOrganization(workspaceId, { isEncrypted: true }),
        isCurrent: () => accountRef.current === accountId,
      });
      if (lastSubmittedIntentRef.current?.requestId === pending.requestId) {
        lastSubmittedIntentRef.current = null;
      }
      refreshPendingLists();
    } catch (err) {
      refreshPendingLists();
      if (accountRef.current !== accountId) return;
      if (err instanceof Error && err.message === 'e2ee_creation_cancelled') return;
      setSavedRequestError(
        err instanceof E2eeCreationDeleteError && err.stage === 'delete'
          ? t('e2ee.create.deleteWorkspaceFailed')
          : t('e2ee.create.deleteFailed')
      );
    } finally {
      submitInFlight.current = false;
      if (accountRef.current === accountId) {
        setDeletingRequestId(null);
        setCreating(false);
      }
    }
  };

  const savedRequestsNode = hasSavedRequests ? (
    <E2eeSavedCreationRequests
      lists={requestLists}
      busy={creating}
      resumingRequestId={resumingRequestId}
      deletingRequestId={deletingRequestId}
      error={savedRequestError}
      canResume={accountConfirmed && Boolean(platform.e2eeWorkspaces?.prepareCreation)}
      canDelete={accountConfirmed && Boolean(platform.e2eeWorkspaces?.prepareCreation)}
      onResume={(pending) => {
        void handleResumePending(pending);
      }}
      onArchive={handleArchivePending}
      onDelete={(pending) => {
        void handleDeletePending(pending);
      }}
    />
  ) : undefined;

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
      >
        {savedRequestsNode}
      </RouteMessage>
    );
  }

  const captureCreateFailed = (reason: WorkspaceCreateFailureReason, startMs: number) => {
    capturePostHogEvent(postHog, 'workspace/create_failed', {
      reason_code: reason,
      is_first_workspace: !hasExistingWorkspaces,
      duration_ms: getDurationSinceMs(startMs),
    });
  };

  const checkoutUrls = (slug: string) => {
    if (isElectronRenderer()) return { returnTarget: 'desktop' as const };
    const billingUrl = `${window.location.origin}/${slug}/settings/billing`;
    return { successUrl: billingUrl, cancelUrl: billingUrl };
  };

  const handleCreateWorkspace = async () => {
    if (!accountId || !accountConfirmed || submitInFlight.current || creating) return;
    const startMs = getPerformanceNowMs();
    if (!trimmedWorkspaceName) {
      setError(t('organization.workspaceNameRequired'));
      captureCreateFailed('missing_name', startMs);
      return;
    }
    if (
      effectiveSlugErrorType ||
      effectiveSlugChecking ||
      !effectiveSlugAvailable ||
      !workspaceSlug
    ) {
      captureCreateFailed(
        effectiveSlugChecking
          ? 'slug_checking'
          : effectiveSlugErrorType
            ? 'slug_invalid'
            : 'slug_unavailable',
        startMs
      );
      return;
    }
    setCreating(true);
    submitInFlight.current = 'create';
    openedCreated.current = false;
    setError(null);
    setSavedRequestError(null);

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
    let release: (() => void) | undefined;
    try {
      if (useEncryption) {
        release = holdPage(live);
        const port = platform.e2eeWorkspaces;
        if (
          !port?.prepareCreation ||
          !accountId ||
          (paidEncryptionUnavailable && !resumableMatchingPending)
        ) {
          throw new Error('Encrypted workspace creation unavailable');
        }
        const intent: PendingE2eeWorkspace = resumableMatchingPending ?? {
          accountId,
          requestId: crypto.randomUUID(),
          name: trimmedWorkspaceName,
          slug: workspaceSlug,
          ...(effectivePaidRequired ? { paid: true as const } : {}),
        };
        // A refused code must stop here, before there is a request to resume.
        const checkoutReferralCode = effectivePaidRequired
          ? await referral.prepareCheckout(true)
          : undefined;
        submittedIntent = intent;
        isFreshIntent = !resumableMatchingPending;
        userEditedFormRef.current = false;
        lastSubmittedIntentRef.current = intent;
        if (isFreshIntent) {
          savePendingE2eeWorkspace(localStorage, intent);
          refreshPendingLists();
        }
        const result = await createOnce(port, intent);
        if (!result || accountRef.current !== accountId) return;
        lastSubmittedIntentRef.current = null;
        if (result.checkoutPending) {
          // The workspace exists now, so a failed checkout is offered again on its billing page.
          const checkout = await createCheckoutSession({
            workspaceId: result.workspaceId,
            interval: billingInterval,
            ...(checkoutReferralCode ? { referralCode: checkoutReferralCode } : {}),
            ...checkoutUrls(result.slug),
          }).catch((error: unknown) => {
            console.error('Failed to start checkout for an encrypted workspace', error);
            return null;
          });
          if (accountRef.current !== accountId) return;
          await openCreatedWorkspace(result, checkout?.url);
          return;
        }
        await openCreatedWorkspace(result);
        refreshPendingLists();
        return;
      }
      if (paidRequired) {
        const checkoutReferralCode = await referral.prepareCheckout(true);
        const result = await createPaidWorkspaceCheckout({
          name: workspaceName.trim(),
          slug: workspaceSlug,
          interval: billingInterval,
          ...(checkoutReferralCode ? { referralCode: checkoutReferralCode } : {}),
          ...checkoutUrls(workspaceSlug),
        });
        capturePostHogEvent(postHog, 'workspace/create_succeeded', {
          workspace_id: result.workspaceId,
          slug_length: result.workspaceSlug.length,
          is_first_workspace: false,
          paid_workspace: true,
          checkout_started: Boolean(result.url),
          duration_ms: getDurationSinceMs(startMs),
        });
        await openCreatedWorkspace(
          { workspaceId: result.workspaceId, slug: result.workspaceSlug, checkoutPending: true },
          result.url
        );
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
      await startMove(createdWorkspaceId);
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
      release?.();
      if (
        useEncryption &&
        submittedIntent &&
        isFreshIntent &&
        err instanceof Error &&
        err.message === 'e2ee_creation_cancelled'
      ) {
        lastSubmittedIntentRef.current = null;
        try {
          clearPendingE2eeWorkspace(localStorage, submittedIntent);
        } catch {
          // Best-effort cleanup on failure.
        }
      }
      refreshPendingLists();
      if (accountRef.current !== accountId) return;
      if (err instanceof Error && err.message === 'e2ee_creation_cancelled') return;
      console.error('Failed to create workspace:', err);
      const code =
        err instanceof ConvexError && err.data && typeof err.data === 'object'
          ? (err.data as { code?: unknown }).code
          : undefined;
      setError(
        typeof code === 'string' && code in REFERRAL_ERROR_KEYS
          ? t(REFERRAL_ERROR_KEYS[code])
          : useEncryption
            ? formatE2eeCreateError(err)
            : t('organization.createFailed')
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
            (paidEncryptionUnavailable && !resumableMatchingPending) ||
            lacksWasmCrypto()))
      }
      hasExistingWorkspaces={hasExistingWorkspaces}
      movingLocalWorkspace={moveFrom !== undefined}
      paidRequired={
        useEncryption ? effectivePaidRequired && !paidEncryptionUnavailable : paidRequired
      }
      savedRequests={savedRequestsNode}
      creationOptions={
        creationEnabled ? (
          <E2eeWorkspaceCreationOption
            selected={useEncryption}
            supported={Boolean(platform.e2eeWorkspaces?.prepareCreation)}
            disabled={creating}
            paidRequired={paidEncryptionUnavailable && !resumableMatchingPending}
            onChange={(next) => {
              if (!next) {
                takeOverForm();
              }
              setEncrypted(next);
              setError(null);
            }}
          />
        ) : undefined
      }
      billingInterval={billingInterval}
      pricing={newWorkspacePricing}
      referralOffer={referral.offer}
      slugChecking={effectiveSlugChecking}
      slugAvailable={effectiveSlugAvailable}
      slugErrorType={effectiveSlugErrorType}
      canResetSlug={canResetSlug}
      onWorkspaceNameChange={(value) => {
        takeOverForm();
        setWorkspaceName(value);
        setError(null);
      }}
      onWorkspaceSlugChange={(value) => {
        takeOverForm();
        setWorkspaceSlug(value);
        setError(null);
      }}
      onResetWorkspaceSlug={resetWorkspaceSlug}
      onBackToWorkspace={workspaceReturnSlug ? handleBackToWorkspace : undefined}
      onBillingIntervalChange={setBillingInterval}
      onSubmit={() => {
        void handleCreateWorkspace();
      }}
    />
  );
}
