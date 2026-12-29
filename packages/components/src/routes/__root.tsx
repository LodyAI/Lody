import { getGithubProjectKey } from '@lody/shared/session-visibility';
import { navigateToResolvedPath } from '@/lib/deep-link-path';
import { receiveMagpieImportAtom } from '@/atoms/magpie-import';
import { isMagpieImportLink } from '@lody/shared';
import { QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import {
  createRootRouteWithContext,
  Outlet,
  useLocation,
  useNavigate,
  useRouter,
  useRouterState,
} from '@tanstack/react-router';
import { machineRpcKeys } from '@/lib/query-client';
import { usePostHog } from '@/lib/posthog-context';
import AppInitializer from '@/components/AppInitializer';
import { ThemeProvider } from '../theme-provider';
import { LanguageProvider } from '../i18n';
import { Toast } from '@lody/ui';
import { toastManager } from '@/lib/toast';
import { NotFound } from '@/components/not-found';
import { Tooltip } from '@lody/ui/tooltip';
import { RuntimeProvider } from '../providers/runtime-provider';
import { markStartupNavigationForEagerSync } from '../providers/startup-network-idle';
import { trackDeferredPostHogPageView } from '../lib/deferred-posthog';
import { scheduleIdleTask } from '../lib/idle-task';
import { Suspense, lazy, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { keepAppRootOffBodyTail } from '../lib/body-tail-sentinel';
import { BootShellBoundary } from '@/components/boot-shell-boundary';
import { ErrorBoundary } from '@/components/error-boundary';
import { StorageFullGuard } from '@/components/storage-full-guard';
import { isMissingEmail } from '@lody/shared';
import { cloudOperations } from '@/lib/cloud-api-operations';
import { ConvexProvider, useAuthClient } from '../providers/convex-provider';
import type { RouterContext } from '../router';
import {
  persistAuthToken,
  signOutWithoutRedirect,
  subscribeLocalAuthStateCleared,
} from '../lib/auth';
import { setLoginHintCookie } from '../lib/login-hint-cookie';
import i18next from 'i18next';
import { getAppCurrentPathWithSearch } from '@/lib/app-location';
import {
  buildSessionLink,
  isAppResourceLink,
  parseAppActionLink,
  parseSessionLink,
  parseTodayLink,
  type AppActionLink,
  type SessionLink,
  type TodayLink,
} from '@lody/shared/session-link';
import type { MachineId } from '@lody/shared';
import { getLocalProjectVisibilityKey } from '@/lib/visible-local-project-index';
import { useOpenSettings } from '@/hooks/use-open-settings';
import {
  SESSION_DEEP_LINK_EVENT,
  pendingSessionLinkAtom,
  resolveSessionLinkWorkspace,
  watchSessionLinkRequest,
  isSessionLinkDestination,
} from '@/lib/session-deep-link';
import { formatExplicitSessionTabSearch } from '@/lib/session-tab-url';
import { usePlatformWorkspaces } from '@lody/platform/react';
import { currentWorkspaceIdAtom } from '@/atoms/workspace-context';
import { onIpcEvent, getIpcServices } from '@/lib/electron-ipc-client';
import { useLeaveReplacedLogin } from '@/hooks/use-leave-replaced-login';
import { useStableSession } from '@/hooks/useStableSession';
import { safeNormalizeCurrentUserFromSessionUser } from '@/lib/current-user';
import { writeAuthBootstrapSnapshot } from '@/lib/auth-bootstrap';
import { toast } from '@/lib/toast';
import { useAtomValue, useSetAtom, useStore } from 'jotai';
import {
  authTokenAtom,
  electronDeepLinkSignInInProgressAtom,
  nativeSignInInProgressAtom,
  nextSettingsActionIntent,
  setWorkspaceContextAtom,
  settingsActionIntentAtom,
  settingsDialogOpenAtom,
  userAtom,
} from '@/atoms';
import { StableSessionProvider } from '../providers/stable-session-provider';
import { isNativeAppShell } from '@/lib/native-platform';
import { resolveDesktopCheckoutReturnDeepLinkPath } from '@/lib/desktop-checkout-return-deep-link';
import { resolveDesktopGitHubInstallDeepLinkPath } from '@/lib/desktop-github-install-deep-link';
import { LodyPostHogProvider } from '../providers/posthog-provider';
import { AppLaunchAnalyticsTracker } from '@/components/app-launch-analytics-tracker';
import { WebCookieConsentBanner } from '@/components/web-cookie-consent-banner';
import { ReferralLeadAttacher } from '@/components/referral-lead-attacher';
import { ShortcutAnalyticsTracker } from '@/components/commands/shortcut-analytics-tracker';
import { ERROR_BOUNDARY_PROBE_EVENT, consumeErrorBoundaryProbe } from '@/lib/error-boundary-probe';
import { capturePostHogEvent } from '@/lib/posthog-analytics';
import { resolveDesktopInviteDeepLinkPath } from '@/lib/desktop-invite-deep-link';
import { resolveDesktopOpenLocalProjectDeepLinkPath } from '@/lib/desktop-open-local-project-deep-link';
import { useDesktopWorkspaceMembershipSync } from '@/hooks/use-desktop-workspace-membership-sync';
import { useCloudMutation } from '@lody/platform/react';
import { localMachineIdAtom } from '@/atoms/local-probe';
import { readDesktopMachinePairingRequestId } from '@/lib/desktop-machine-pairing-deep-link';
import { useAuthenticatedConvex } from '@/hooks/use-authenticated-convex';
import { useConvexErrorMessage } from '@/hooks/use-convex-error-message';
import { AuthenticatedConvexProvider } from '../providers/authenticated-convex-provider';
import { InterfaceFontController } from '@/components/interface-font-controller';
import { PlatformContext, useStoreValue } from '@lody/platform/react';
import { isLocalAppPlatform, useAppCapability } from '@/lib/app-platform';
import {
  AppCompositionContext,
  readLastLocalWorkspace,
  localWorkspacesSupported,
  resolveAppComposition,
  signInRequestStore,
  useIsLocalComposition,
} from '@/lib/app-composition';
import { readStoredAuthToken } from '@/lib/auth-bootstrap';
import { getLocalPlatformProvider } from '../providers/local-platform-provider';
import { LocalPlatformAuthProvider } from '../providers/local-platform-auth-provider';
import { CloudPlatformProvider } from '../providers/cloud-platform-provider';
import { TodayCompanionHost } from '@/components/today/today-companion-host';
import { useOpenToday } from '@/components/today/use-open-today';
const LazyE2eBridgeMount = lazy(() =>
  import('@/lib/e2e-bridge').then((module) => ({ default: module.E2eBridgeMount }))
);

const PENDING_MACHINE_PAIRING_KEY = 'lody:pending-machine-pairing-request';

export const Route = createRootRouteWithContext<RouterContext>()({
  component: RootComponent,
  notFoundComponent: NotFound,
  head: () => ({
    meta: [
      {
        charSet: 'utf-8',
      },
      {
        name: 'viewport',
        content: 'width=device-width, initial-scale=1',
      },
    ],
  }),
});

export function MachineRpcQueryCacheGuard() {
  const queryClient = useQueryClient();
  const workspaceId = useAtomValue(currentWorkspaceIdAtom);
  const previousWorkspaceIdRef = useRef<string | null>(null);

  useEffect(() => {
    const previous = previousWorkspaceIdRef.current;
    previousWorkspaceIdRef.current = workspaceId ?? null;
    if (previous && previous !== workspaceId) {
      queryClient.removeQueries({ queryKey: machineRpcKeys.workspace(previous) });
      queryClient.removeQueries({ queryKey: ['pr-diff', previous] });
    }
  }, [queryClient, workspaceId]);

  useEffect(
    () =>
      subscribeLocalAuthStateCleared(() => {
        queryClient.clear();
      }),
    [queryClient]
  );

  return null;
}

function useAppComposition() {
  const signInRequested = useStoreValue(signInRequestStore) !== 'none';
  const [desktopSignedIn, setDesktopSignedIn] = useState(
    () => typeof window !== 'undefined' && window.__LODY_DESKTOP_SIGNED_IN__ === true
  );
  useEffect(() => subscribeLocalAuthStateCleared(() => setDesktopSignedIn(false)), []);
  // The committed matches, not the pending location: the tree and the page it renders
  // change in one step.
  const pathname = useRouterState({
    select: (state) => state.matches.at(-1)?.pathname ?? state.location.pathname,
  });
  if (isLocalAppPlatform()) return 'local';
  if (!localWorkspacesSupported()) return 'cloud';
  return resolveAppComposition({
    pathname,
    signedIn: readStoredAuthToken() !== null || desktopSignedIn,
    signInRequested,
    lastOpenedLocal: readLastLocalWorkspace() !== null,
  });
}

function RootComponent() {
  const { authClient, queryClient, createE2eeRuntime, prepareE2eeCreation } =
    useRouter().options.context;
  useLayoutEffect(() => keepAppRootOffBodyTail(), []);

  const composition = useAppComposition();

  // Local workspaces: same inner app shell, but the auth/Convex layers are replaced by
  // static no-op contexts. Opening the other kind of workspace remounts everything below,
  // so within one tree the platform never changes.
  if (composition === 'local') {
    return (
      <AppCompositionContext.Provider key="local" value="local">
        <QueryClientProvider client={queryClient}>
          <MachineRpcQueryCacheGuard />
          <PlatformContext.Provider value={getLocalPlatformProvider()}>
            <LocalPlatformAuthProvider authClient={authClient}>
              <RootApp />
            </LocalPlatformAuthProvider>
          </PlatformContext.Provider>
        </QueryClientProvider>
      </AppCompositionContext.Provider>
    );
  }

  return (
    <AppCompositionContext.Provider key="cloud" value="cloud">
      <QueryClientProvider client={queryClient}>
        <MachineRpcQueryCacheGuard />
        <ConvexProvider authClient={authClient}>
          <StableSessionProvider>
            <AuthenticatedConvexProvider>
              <CloudPlatformProvider
                createE2eeRuntime={createE2eeRuntime}
                prepareE2eeCreation={prepareE2eeCreation}
              >
                <RootApp />
              </CloudPlatformProvider>
            </AuthenticatedConvexProvider>
          </StableSessionProvider>
        </ConvexProvider>
      </QueryClientProvider>
    </AppCompositionContext.Provider>
  );
}

function ErrorBoundaryProbe() {
  const [eventProbeCount, setEventProbeCount] = useState(0);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;

    const triggerProbe = () => setEventProbeCount((count) => count + 1);
    window.addEventListener(ERROR_BOUNDARY_PROBE_EVENT, triggerProbe);
    return () => window.removeEventListener(ERROR_BOUNDARY_PROBE_EVENT, triggerProbe);
  }, []);

  if (eventProbeCount > 0 || consumeErrorBoundaryProbe()) {
    const error = new Error('Lody ErrorBoundary probe');
    error.name = 'LodyErrorBoundaryProbeError';
    throw error;
  }

  return null;
}

function RootApp() {
  const {
    data: session,
    hasLocalToken,
    hasRawUser,
    isOptimistic,
    isPending,
    isRetrying,
    error,
    loginReplaced,
  } = useStableSession();
  const isElectron = typeof window !== 'undefined' && window.__LODY_ELECTRON__ === true;
  const isNativeApp = isNativeAppShell();
  const telemetryEnabled = useAppCapability('telemetry');
  const cloudAccount = useAppCapability('cloudAccount');
  const isLocalComposition = useIsLocalComposition();
  const setUser = useSetAtom(userAtom);
  const setAuthToken = useSetAtom(authTokenAtom);
  const currentUser = useMemo(() => {
    if (!session?.user) {
      return null;
    }
    return safeNormalizeCurrentUserFromSessionUser(session.user);
  }, [session?.user]);
  const multiWorkspaceAvailable = useAppCapability('multiWorkspace');
  useDesktopWorkspaceMembershipSync(multiWorkspaceAvailable ? (currentUser?.id ?? null) : null);

  useEffect(() => {
    if (typeof document === 'undefined') {
      return undefined;
    }

    document.documentElement.classList.toggle('native-mobile-shell', isNativeApp);
    document.body.classList.toggle('native-mobile-shell', isNativeApp);

    return () => {
      document.documentElement.classList.remove('native-mobile-shell');
      document.body.classList.remove('native-mobile-shell');
    };
  }, [isNativeApp]);

  useEffect(() => {
    if (!cloudAccount || isPending || isRetrying || error || isOptimistic) {
      return;
    }
    setLoginHintCookie(hasRawUser);
  }, [cloudAccount, error, hasRawUser, isOptimistic, isPending, isRetrying]);

  useEffect(() => {
    if (currentUser) {
      setUser(currentUser);
      // The signed-in account's copy stays while a local workspace is open.
      if (cloudAccount) writeAuthBootstrapSnapshot(currentUser);
      return;
    }
    if (!hasLocalToken || loginReplaced) {
      setUser(null);
    }
  }, [cloudAccount, currentUser, hasLocalToken, loginReplaced, setUser]);

  useEffect(() => {
    if (!cloudAccount) return;
    const token = session?.session?.token ?? null;
    if (token) {
      setAuthToken(token);
      persistAuthToken(token);
      return;
    }
    if (!hasLocalToken || loginReplaced) {
      setAuthToken(null);
    }
  }, [cloudAccount, hasLocalToken, loginReplaced, session?.session?.token, setAuthToken]);

  return (
    <LodyPostHogProvider>
      {telemetryEnabled && <AppLaunchAnalyticsTracker />}
      {telemetryEnabled && <ShortcutAnalyticsTracker />}
      <SessionDeepLinkRouter />
      <ReferralLeadAttacher
        userId={
          hasRawUser && !isPending && !isRetrying && !error && !isOptimistic
            ? (currentUser?.id ?? null)
            : null
        }
      />
      {isElectron && <DesktopDeepLinkRouter />}
      <ThemeProvider>
        <InterfaceFontController enabled={isElectron} />
        <Tooltip.Provider timeout={0}>
          <AppInitializer>
            <LanguageProvider>
              <>
                <Toast.Provider
                  manager={toastManager}
                  closeLabel={i18next.t('common.close', 'Close')}
                />
                {/* Auth invalidation must remain mounted even if the runtime fails. */}
                <RootLocationEffects />
                {/* Outside the runtime boundary: a full disk can be what broke the runtime. */}
                {isElectron && <StorageFullGuard />}
                <ErrorBoundary name="RootRuntime" variant="page" propagateAuthErrors={false}>
                  <RuntimeProvider>
                    {isElectron && window.__LODY_E2E__ === true && (
                      <Suspense fallback={null}>
                        <LazyE2eBridgeMount />
                      </Suspense>
                    )}
                    <RootOutletBoundary />
                    {isElectron && isLocalComposition && <TodayCompanionHost />}
                  </RuntimeProvider>
                </ErrorBoundary>
                {telemetryEnabled && !isElectron && <WebCookieConsentBanner />}
                {/* <TanStackRouterDevtools /> */}
              </>
            </LanguageProvider>
          </AppInitializer>
        </Tooltip.Provider>
      </ThemeProvider>
    </LodyPostHogProvider>
  );
}

/**
 * Owns every location-driven root effect (pageview tracking, auth redirects,
 * session-expiry handling). Renders nothing; keeping the subscription here
 * instead of in `RootApp` keeps the app-wide provider stack out of the
 * per-navigation re-render.
 */
function RootLocationEffects() {
  const location = useLocation();
  const navigate = useNavigate();
  const authClient = useAuthClient();
  const {
    data: session,
    hasRawUser,
    isOptimistic,
    isPending,
    isRetrying,
    error,
    confirmedUnauthenticated,
    loginReplaced,
  } = useStableSession();
  const userEmail = session?.user?.email;
  const electronSignInInProgress = useAtomValue(electronDeepLinkSignInInProgressAtom);
  const nativeSignInInProgress = useAtomValue(nativeSignInInProgressAtom);
  const setUser = useSetAtom(userAtom);
  const setAuthToken = useSetAtom(authTokenAtom);
  const setWorkspaceContext = useSetAtom(setWorkspaceContextAtom);
  const authInvalidationRef = useRef(false);

  useEffect(() => {
    markStartupNavigationForEagerSync();
    // Page views are telemetry, so they wait for idle rather than extending the
    // keydown task that navigated. Cancelling on href change also collapses a
    // burst of session switches into the one view the user landed on.
    const href = location.href;
    return scheduleIdleTask(() => trackDeferredPostHogPageView(href));
  }, [location.href]);

  useEffect(() => {
    // Defensive cleanup: on rare unmount/race conditions a Radix/vaul "modal layer" can leave
    // `document.body` stuck with `pointer-events: none`, making the app feel frozen.
    if (typeof document === 'undefined') return;
    if (document.body.style.pointerEvents === 'none') {
      document.body.style.pointerEvents = '';
    }
  }, [location.pathname]);

  useEffect(() => {
    if (isPending || isRetrying || error || isOptimistic || !hasRawUser) {
      return;
    }
    if (!isMissingEmail(userEmail)) {
      return;
    }
    if (location.pathname === '/complete-email') {
      return;
    }
    const redirectPath =
      typeof window === 'undefined' ? location.pathname : getAppCurrentPathWithSearch();
    void navigate({ to: '/complete-email', search: { redirect: redirectPath }, replace: true });
  }, [
    error,
    hasRawUser,
    isOptimistic,
    isPending,
    isRetrying,
    location.pathname,
    location.search,
    navigate,
    userEmail,
  ]);

  useEffect(() => {
    if (hasRawUser && !confirmedUnauthenticated) {
      authInvalidationRef.current = false;
    }
  }, [confirmedUnauthenticated, hasRawUser]);

  useLeaveReplacedLogin(Boolean(loginReplaced), electronSignInInProgress || nativeSignInInProgress);

  useEffect(() => {
    if (!confirmedUnauthenticated || authInvalidationRef.current) {
      return;
    }
    if (location.pathname === '/onboarding') {
      return;
    }

    // A desktop deep-link sign-in is mid-flight: the browser handed the token
    // back but the session has not finished resolving. The brief
    // `confirmedUnauthenticated` window here is expected, not an expired session
    // — invalidating now would sign the user out, toast, and redirect right as
    // the login is about to succeed. Wait for it to resolve (or time out).
    if (electronSignInInProgress) {
      return;
    }
    if (nativeSignInInProgress) {
      return;
    }

    authInvalidationRef.current = true;
    const redirectPath =
      typeof window === 'undefined' ? location.pathname : getAppCurrentPathWithSearch();

    setUser(null);
    setAuthToken(null);
    setWorkspaceContext({ slug: null, workspaceId: null });

    void signOutWithoutRedirect(authClient);
    toast.error(i18next.t('login.sessionExpired'));
    void navigate({
      to: '/login',
      search: { redirect: redirectPath, expired: '1' },
      replace: true,
    });
  }, [
    authClient,
    confirmedUnauthenticated,
    electronSignInInProgress,
    location.pathname,
    nativeSignInInProgress,
    navigate,
    setAuthToken,
    setWorkspaceContext,
    setUser,
  ]);

  return null;
}

/**
 * The root Outlet wrapped in its error boundary. Subscribes to the location
 * (for `resetKeys`) so `RootApp` and the providers above don't have to.
 */
function RootOutletBoundary() {
  const location = useLocation({
    select: (l) => ({ pathname: l.pathname, search: l.search }),
  });
  return (
    <ErrorBoundary
      name="RootOutlet"
      variant="page"
      resetKeys={[location.pathname, location.search]}
      showErrorDetails
      propagateAuthErrors={false}
    >
      <BootShellBoundary>
        <ErrorBoundaryProbe />
        <Outlet />
      </BootShellBoundary>
    </ErrorBoundary>
  );
}

function SessionDeepLinkRouter() {
  const store = useStore();
  const navigationTarget = useAtomValue(pendingSessionLinkAtom);
  const location = useLocation();
  const [settledNavigation, setSettledNavigation] = useState<{
    target: SessionLink;
    slug: string;
  } | null>(null);
  const setNavigationTarget = useSetAtom(pendingSessionLinkAtom);
  const workspaces = usePlatformWorkspaces();
  const currentWorkspaceId = useAtomValue(currentWorkspaceIdAtom);
  const navigate = useNavigate();
  const [pending, setPending] = useState<SessionLink | null>(null);
  useEffect(() => {
    if (!navigationTarget) return undefined;
    return watchSessionLinkRequest(store, navigationTarget, () => {
      toast.error(i18next.t('deepLink.openFailed', 'Unable to open this conversation.'));
    });
  }, [navigationTarget, store]);
  useEffect(() => {
    if (!settledNavigation || settledNavigation.target !== navigationTarget) return;
    if (
      !isSessionLinkDestination(
        navigationTarget,
        settledNavigation.slug,
        location.pathname,
        location.search.tab
      )
    ) {
      setNavigationTarget(null);
    }
  }, [
    navigationTarget,
    settledNavigation,
    location.pathname,
    location.search,
    setNavigationTarget,
  ]);
  useEffect(() => {
    const receive = (raw: unknown) => {
      if (typeof raw !== 'string') return;
      const today = parseTodayLink(raw);
      if (today) {
        setPendingToday(today);
        return;
      }
      const action = parseAppActionLink(raw);
      if (action) {
        setPendingAction(action);
        return;
      }
      const link = parseSessionLink(raw);
      if (link) {
        setNavigationTarget(null);
        setPending(link);
      }
    };
    const onOpen = (event: Event) => receive((event as CustomEvent<unknown>).detail);
    window.addEventListener(SESSION_DEEP_LINK_EVENT, onOpen);
    return () => {
      window.removeEventListener(SESSION_DEEP_LINK_EVENT, onOpen);
    };
  }, [setNavigationTarget]);
  const [pendingToday, setPendingToday] = useState<TodayLink | null>(null);
  const [pendingAction, setPendingAction] = useState<AppActionLink | null>(null);
  const openToday = useOpenToday();
  const { openSettings } = useOpenSettings();
  useEffect(() => {
    if (!pendingAction) return;
    const resolution = resolveSessionLinkWorkspace(
      { sessionId: '' as SessionLink['sessionId'], workspaceId: pendingAction.workspaceId },
      workspaces,
      currentWorkspaceId
    );
    if (resolution.kind === 'wait') return;
    setPendingAction(null);
    if (resolution.kind === 'unavailable') {
      toast.error(
        i18next.t(
          'deepLink.workspaceUnavailable',
          'This workspace is unavailable in this version of Lody. Open the link in the installation that owns it.'
        )
      );
      return;
    }
    const sameWorkspace = resolution.workspaceId === currentWorkspaceId;
    if (pendingAction.kind === 'schedules') {
      store.set(settingsDialogOpenAtom, false);
      if (pendingAction.create || pendingAction.scheduleId) {
        void navigate({
          to: '/$workspaceName/schedules/$scheduleId',
          params: {
            workspaceName: resolution.slug,
            scheduleId: pendingAction.create ? 'new' : pendingAction.scheduleId!,
          },
        });
      } else {
        void navigate({
          to: '/$workspaceName/schedules',
          params: { workspaceName: resolution.slug },
        });
      }
      return;
    }
    const machineId =
      'machineId' in pendingAction ? (pendingAction.machineId as MachineId | undefined) : undefined;
    const projectKey =
      pendingAction.tab === 'projects'
        ? pendingAction.repoFullName
          ? getGithubProjectKey(pendingAction.repoFullName)
          : pendingAction.localProjectId && pendingAction.machineId
            ? getLocalProjectVisibilityKey(pendingAction.machineId, pendingAction.localProjectId)
            : undefined
        : undefined;
    if (sameWorkspace) {
      // Appearance is part of Preferences; older links still name it.
      // Dynamic deep-link dispatch: tab and action are correlated by construction,
      // which the per-tab options type cannot express for a union-typed action.
      openSettings(pendingAction.tab === 'appearance' ? 'preferences' : pendingAction.tab, {
        machineId,
        projectKey,
        action: pendingAction,
      } as never);
      return;
    }
    store.set(settingsActionIntentAtom, nextSettingsActionIntent(pendingAction));
    void navigate({
      to: `/$workspaceName/settings/${pendingAction.tab}`,
      params: { workspaceName: resolution.slug },
      search: {
        ...(machineId ? { machine: machineId } : {}),
        ...(projectKey ? { project: projectKey } : {}),
      } as never,
    });
  }, [currentWorkspaceId, navigate, openSettings, pendingAction, store, workspaces]);
  useEffect(() => {
    // A Today page link (specs/today-outline.md): open that member's day in its workspace.
    if (!pendingToday) return;
    const resolution = resolveSessionLinkWorkspace(
      { sessionId: '' as SessionLink['sessionId'], workspaceId: pendingToday.workspaceId },
      workspaces,
      currentWorkspaceId
    );
    if (resolution.kind === 'wait') return;
    setPendingToday(null);
    if (resolution.kind === 'unavailable') {
      toast.error(
        i18next.t(
          'deepLink.workspaceUnavailable',
          'This workspace is unavailable in this version of Lody. Open the link in the installation that owns it.'
        )
      );
      return;
    }
    // Pinned beside this workspace's sidebar, the column opens the day in place.
    openToday({
      workspaceSlug: resolution.slug,
      sameWorkspace: resolution.workspaceId === currentWorkspaceId,
      member: pendingToday.userId,
      date: pendingToday.date,
      focus: pendingToday.focus,
    });
  }, [currentWorkspaceId, openToday, pendingToday, workspaces]);
  useEffect(() => {
    // Let auth/provisioning and the default landing settle before applying the explicit target.
    if (!pending) return;
    const resolution = resolveSessionLinkWorkspace(pending, workspaces, currentWorkspaceId);
    if (resolution.kind === 'wait') return;
    const { workspaceId } = resolution;
    setPending(null);
    if (resolution.kind === 'unavailable') {
      toast.error(
        i18next.t(
          'deepLink.workspaceUnavailable',
          'This workspace is unavailable in this version of Lody. Open the link in the installation that owns it.'
        )
      );
      const app = getIpcServices()?.app;
      if (app)
        void app
          .getLinkInstallations()
          .then((installations) => {
            for (const installation of installations) {
              toast.info(installation.name, {
                duration: 0,
                action: {
                  label: i18next.t('deepLink.openHere', 'Open with this app'),
                  onClick: () => {
                    void app
                      .openSessionInInstallation(
                        buildSessionLink({ ...pending, workspaceId }),
                        installation.scheme
                      )
                      .catch(() =>
                        toast.error(
                          i18next.t('deepLink.openFailed', 'Unable to open this conversation.')
                        )
                      );
                  },
                },
              });
            }
          })
          .catch(() => {});
      return;
    }
    const target = { ...pending, workspaceId };
    setNavigationTarget(target);
    void navigate({
      to: '/$workspaceName/sessions/$sessionId',
      params: { workspaceName: resolution.slug, sessionId: pending.sessionId },
      search: { tab: formatExplicitSessionTabSearch(pending.tabSessionId ?? pending.sessionId) },
    })
      .then(() => {
        if (store.get(pendingSessionLinkAtom) === target)
          setSettledNavigation({ target, slug: resolution.slug });
      })
      .catch(() => {
        if (store.get(pendingSessionLinkAtom) === target) {
          setNavigationTarget(null);
          toast.error(i18next.t('deepLink.openFailed', 'Unable to open this conversation.'));
        }
      });
  }, [pending, workspaces, currentWorkspaceId, navigate, setNavigationTarget, store]);
  return null;
}

function DesktopDeepLinkRouter() {
  const location = useLocation();
  const navigate = useNavigate();
  const postHog = usePostHog();
  const localMachineId = useAtomValue(localMachineIdAtom);
  const receiveMagpieImport = useSetAtom(receiveMagpieImportAtom);
  const currentUser = useAtomValue(userAtom);
  const { isAuthenticated: isConvexAuthenticated, isLoading: isConvexAuthLoading } =
    useAuthenticatedConvex();
  const getConvexErrorMessage = useConvexErrorMessage();
  const claimMachinePairing = useCloudMutation(cloudOperations.machinePairing.claimFromDesktop);
  const [pendingMachinePairingRequestId, setPendingMachinePairingRequestId] = useState<
    string | null
  >(() => {
    if (typeof window === 'undefined') return null;
    return window.sessionStorage.getItem(PENDING_MACHINE_PAIRING_KEY);
  });

  useEffect(() => {
    if (
      !pendingMachinePairingRequestId ||
      !localMachineId ||
      !currentUser ||
      isConvexAuthLoading ||
      !isConvexAuthenticated
    ) {
      return undefined;
    }
    let cancelled = false;
    void claimMachinePairing({
      requestId: pendingMachinePairingRequestId as never,
      machineId: localMachineId,
      machineName: window.__LODY_PLATFORM__?.machineName ?? localMachineId,
    })
      .then(() => {
        if (cancelled) return;
        window.sessionStorage.removeItem(PENDING_MACHINE_PAIRING_KEY);
        setPendingMachinePairingRequestId(null);
        toast.success(i18next.t('machinePairing.desktopClaimed', 'This machine is connected.'));
      })
      .catch((error) => {
        if (cancelled) return;
        window.sessionStorage.removeItem(PENDING_MACHINE_PAIRING_KEY);
        setPendingMachinePairingRequestId(null);
        toast.error(
          getConvexErrorMessage(
            error,
            i18next.t(
              'machinePairing.desktopClaimFailed',
              'Could not connect this machine. Create a new connection request and try again.'
            )
          )
        );
      });
    return () => {
      cancelled = true;
    };
  }, [
    claimMachinePairing,
    currentUser,
    getConvexErrorMessage,
    isConvexAuthenticated,
    isConvexAuthLoading,
    localMachineId,
    pendingMachinePairingRequestId,
  ]);

  useEffect(() => {
    if (typeof window === 'undefined' || window.__LODY_ELECTRON__ !== true) {
      return undefined;
    }
    return onIpcEvent('app.deepLink', (url) => {
      if (isMagpieImportLink(url)) {
        try {
          receiveMagpieImport(url);
        } catch {
          toast.error(i18next.t('magpieImport.invalidLink', 'This Magpie import link is invalid.'));
        }
        return;
      }
      if (isAppResourceLink(url)) {
        window.dispatchEvent(new CustomEvent(SESSION_DEEP_LINK_EVENT, { detail: url }));
        return;
      }
      const invitePath = resolveDesktopInviteDeepLinkPath(url);
      const machinePairingRequestId = readDesktopMachinePairingRequestId(url);
      const openLocalProjectPath = resolveDesktopOpenLocalProjectDeepLinkPath(
        url,
        location.pathname
      );
      capturePostHogEvent(postHog, 'auth/electron_deep_link_received', {
        deep_link_kind: invitePath
          ? 'invite_open'
          : machinePairingRequestId
            ? 'machine_pairing'
            : openLocalProjectPath
              ? 'open_local_project'
              : 'other',
      });

      if (machinePairingRequestId) {
        window.sessionStorage.setItem(PENDING_MACHINE_PAIRING_KEY, machinePairingRequestId);
        setPendingMachinePairingRequestId(machinePairingRequestId);
        return;
      }

      // A desktop-initiated Stripe checkout/portal finished in the system
      // browser; land back on the billing settings tab. The billing page's
      // reconcile polling has usually already flipped the plan by now — this
      // deep link exists to focus the app and show the result.
      const checkoutReturnPath = resolveDesktopCheckoutReturnDeepLinkPath(url, location.pathname);
      if (checkoutReturnPath) {
        navigateToResolvedPath(navigate, checkoutReturnPath);
        return;
      }

      if (invitePath) {
        const target = new URL(invitePath, 'https://lody.invalid');
        void navigate({ to: target.pathname, hash: target.hash.slice(1), replace: true });
        return;
      }

      // `lody app <dir>` in a terminal: land on the new-chat composer with the
      // local project the CLI already resolved preselected.
      if (openLocalProjectPath) {
        navigateToResolvedPath(navigate, openLocalProjectPath);
        return;
      }

      const target = 'settings';
      const targetPath = resolveDesktopGitHubInstallDeepLinkPath(url, location.pathname, {
        target,
      });
      if (!targetPath) {
        return;
      }

      navigateToResolvedPath(navigate, targetPath);
    });
  }, [location.pathname, navigate, postHog, receiveMagpieImport]);

  return null;
}
