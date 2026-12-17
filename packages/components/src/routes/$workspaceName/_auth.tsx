import { useLegacyWorkspaceQueryStatus } from '@/hooks/use-workspace-feature';
import { useWorkspaceNotificationMutation } from '@/hooks/use-workspace-notifications';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { useCloudMutation, useCloudQuery, usePlatformCapability } from '@lody/platform/react';
import { cloudOperations } from '@/lib/cloud-api-operations';
import { createFileRoute } from '@tanstack/react-router';
import { AuthenticatedWorkspaceContent } from '@/components/authenticated-workspace-content';
import { BootNavigate } from '@/components/boot-navigate';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useOrganization } from '@/hooks/useOrganization';
import { useAtomValue, useSetAtom } from 'jotai';
import { runtimeInitializingAtom, userAtom } from '@/atoms';
import { useStableSession } from '@/hooks/useStableSession';
import { useOnlineMachineIds } from '@/hooks/use-machine-online-status';
import { usePostHog } from '@/lib/posthog-context';
import { safeNormalizeCurrentUserFromSessionUser } from '@/lib/current-user';
import { getAppCurrentPathWithSearch } from '@/lib/app-location';
import { deriveConvexSiteUrl } from '@lody/shared';
import {
  capturePostHogActiveUser,
  capturePostHogEvent,
  capturePostHogOutcome,
  detectLaunchOsFromEnv,
  getAppLaunchPerformanceProperties,
  getDurationSinceMs,
  getPerformanceNowMs,
} from '@/lib/posthog-analytics';
import { identifyPostHogUser } from '@/lib/posthog-identity';
import { inferIsNewUser, readAndClearPendingOAuth } from '@/lib/oauth-return-analytics';
import { installPushPort, schedulePushTask } from '@/lib/push-notifications';
import { PreloadedMainLayout } from '@/components/preloaded-main-layout';
import { RouteMessage } from '@/components/route-message';
import { BlockingWaitPlaceholder } from '@/components/blocking-wait-placeholder';
import { useVisibleMachineMetas } from '@/hooks/use-visible-machine-metas';
import { useFireOncePerKey } from '@/hooks/use-fire-once';
import { type LodyLiveActivityBridge, useLodyLiveActivity } from '@/hooks/use-lody-live-activity';
import { isNativeIOSAppShell } from '@/lib/native-platform';
import { isLocalAppPlatform } from '@/lib/app-platform';
import { useResolvedWorkspaceScope } from '../../hooks/use-resolved-workspace-scope';
import { WorkspaceSyncStuckReporter } from '@/components/workspace-sync-stuck-reporter';
import {
  resolveWorkspaceDataWaitKind,
  useRecordWorkspaceDataReady,
  WorkspaceDataWait,
} from '@/components/workspace-data-wait';
import { useOptionalAuthenticatedConvex } from '../../hooks/use-authenticated-convex';
import { BillingOverviewPreload } from '../../hooks/use-billing-overview-preload';
import { useFlushPendingCloudMachineSendWakes } from '../../hooks/use-ensure-cloud-machine-awake';
import {
  useWorkspaceCloudMachineProvisionNotifications,
  useWorkspaceCloudMachinesSync,
} from '../../hooks/use-workspace-cloud-machines';
import { useOpenSettings } from '@/hooks/use-open-settings';

const AUTH_ROUTE_PUSH_LOGIN_IDLE_TIMEOUT_MS = 10_000;

function normalizeConvexSiteUrl(rawUrl: string | undefined): string | null {
  const trimmed = rawUrl?.trim();
  if (!trimmed) {
    return null;
  }
  return deriveConvexSiteUrl(trimmed);
}

function resolveLiveActivityPermissionActionsConvexSiteUrl(): string | null {
  return normalizeConvexSiteUrl(
    import.meta.env.VITE_CONVEX_SITE_URL || import.meta.env.VITE_CONVEX_DEPLOY_URL
  );
}

export const Route = createFileRoute('/$workspaceName/_auth')({
  component: MainLayoutComponent,
});

function MainLayoutComponent() {
  const { workspaceName } = Route.useParams();
  // Local (open-source) platform: no cloud session/organization machinery.
  // The parent $workspaceName guard already resolved the implicit workspace,
  // so mount the layout directly.
  if (isLocalAppPlatform()) {
    return <LocalPlatformLayoutContent workspaceName={workspaceName} />;
  }
  return <CloudMainLayoutComponent workspaceName={workspaceName} />;
}

function LocalPlatformLayoutContent({ workspaceName }: { workspaceName: string }) {
  return (
    <>
      {/* Same dock-badge / live-activity wiring as the cloud layout. */}
      <LodyLiveActivityHost workspaceName={workspaceName} />
      <WorkspaceSyncStuckReporter />
      <PreloadedMainLayout>
        <AuthenticatedWorkspaceContent />
      </PreloadedMainLayout>
    </>
  );
}

function CloudMainLayoutComponent({ workspaceName }: { workspaceName: string }) {
  const { t } = useTranslation();
  const {
    data: session,
    confirmedUnauthenticated,
    hasLocalToken,
    isPending,
    isRetrying,
    error,
  } = useStableSession();
  const setRuntimeInitializing = useSetAtom(runtimeInitializingAtom);
  const { workspaceId: currentWorkspaceId } = useResolvedWorkspaceScope();
  const { machines: machineMetaMap } = useVisibleMachineMetas({ includeMachineFlock: false });
  const onlineMachineIdSet = useOnlineMachineIds();
  const [sessionSettled, setSessionSettled] = useState(!isPending);
  const postHog = usePostHog();
  const authRouteStartMsRef = useRef(getPerformanceNowMs());
  const fireAuthReadyOnce = useFireOncePerKey();
  const fireCliReadyOnce = useFireOncePerKey();
  const onlineMachineCount = useMemo(() => {
    let count = 0;
    for (const machineId of machineMetaMap.keys()) {
      if (onlineMachineIdSet.has(machineId)) {
        count += 1;
      }
    }
    return count;
  }, [machineMetaMap, onlineMachineIdSet]);
  const hasOnlineMachine = onlineMachineCount > 0;
  const currentUser = useMemo(() => {
    if (!session?.user) {
      return null;
    }
    return safeNormalizeCurrentUserFromSessionUser(session.user);
  }, [session?.user]);
  const analyticsUserWorkspaceKey = useMemo(() => {
    if (!currentUser || !currentWorkspaceId) {
      return null;
    }
    return `${currentUser.id}:${currentWorkspaceId}`;
  }, [currentUser, currentWorkspaceId]);

  useEffect(() => {
    if (!isPending) {
      setSessionSettled(true);
    }
  }, [isPending]);

  useEffect(() => {
    if (isPending || isRetrying || session?.user) {
      return;
    }
    if (error || sessionSettled) {
      setRuntimeInitializing(false);
    }
  }, [error, isPending, isRetrying, session?.user, sessionSettled, setRuntimeInitializing]);

  useEffect(() => {
    if (!postHog || !currentUser) {
      return;
    }

    identifyPostHogUser(postHog, currentUser);
    const pendingOAuth = readAndClearPendingOAuth();
    if (pendingOAuth) {
      capturePostHogOutcome(postHog, 'auth/oauth_returned', 'success', {
        provider: pendingOAuth.provider,
        login_surface: pendingOAuth.login_surface,
        is_new_user: inferIsNewUser(session?.user),
      });
    }
  }, [currentUser, currentWorkspaceId, postHog, session?.user]);

  useEffect(() => {
    if (!postHog || !currentUser || !analyticsUserWorkspaceKey) {
      return;
    }
    if (!fireAuthReadyOnce(analyticsUserWorkspaceKey)) {
      return;
    }

    const authReadyProperties = {
      user_id: currentUser.id,
      workspace_id: currentWorkspaceId ?? null,
      has_local_token: hasLocalToken,
      online_machine_count: onlineMachineCount,
      auth_route_ready_ms: getDurationSinceMs(authRouteStartMsRef.current),
      // Record OS on a per-login basis (event property, not a person property) so
      // a user signing in from multiple platforms is counted under each OS they
      // use — `useFireOncePerKey` is per-mount, so every device/app load emits its
      // own value. Anonymous launches deliberately omit OS (see app/launch).
      launch_os: detectLaunchOsFromEnv(),
      ...getAppLaunchPerformanceProperties(),
    };
    capturePostHogActiveUser(postHog, authReadyProperties);
  }, [
    analyticsUserWorkspaceKey,
    currentUser,
    currentWorkspaceId,
    fireAuthReadyOnce,
    hasLocalToken,
    onlineMachineCount,
    postHog,
  ]);

  useEffect(() => {
    if (!postHog || !currentUser || !analyticsUserWorkspaceKey || !hasOnlineMachine) {
      return;
    }
    if (!fireCliReadyOnce(analyticsUserWorkspaceKey)) {
      return;
    }
    capturePostHogEvent(postHog, 'onboarding/cli_ready', {
      user_id: currentUser.id,
      workspace_id: currentWorkspaceId ?? null,
      online_machine_count: onlineMachineCount,
    });
  }, [
    analyticsUserWorkspaceKey,
    currentUser,
    currentWorkspaceId,
    fireCliReadyOnce,
    hasOnlineMachine,
    onlineMachineCount,
    postHog,
  ]);

  const pushConfiguration = useCloudQuery(
    cloudOperations.pushSubscriptions.configuration,
    typeof window !== 'undefined' && window.__LODY_ELECTRON__ === true ? 'skip' : {}
  );
  const registerPush = useWorkspaceNotificationMutation(cloudOperations.pushSubscriptions.register);
  const notificationRuntime = useAtomValue(activeWorkspaceRuntimeAtom);
  const notificationAdmission = useLegacyWorkspaceQueryStatus(currentWorkspaceId, true);
  const unregisterPush = useCloudMutation(cloudOperations.pushSubscriptions.unregister);
  useEffect(
    () =>
      installPushPort({
        register: (input) =>
          registerPush({ ...input, workspaceId: currentWorkspaceId ?? undefined }),
        unregister: unregisterPush,
        selfHostedEnabled: pushConfiguration?.selfHostedEnabled,
      }),
    [registerPush, unregisterPush, currentWorkspaceId, pushConfiguration?.selfHostedEnabled]
  );

  useEffect(() => {
    const token = session?.session?.token;
    if (!currentUser || !token || !pushConfiguration || notificationAdmission !== 'allowed') {
      return undefined;
    }
    if (typeof window !== 'undefined' && window.__LODY_ELECTRON__ === true) {
      return undefined;
    }

    return schedulePushTask(async (pushClient, signal) => {
      try {
        await pushClient.login(currentUser.id, token);
        // A subsequent login owns the new generation; an old effect must not log it out.
        if (signal.aborted) return;
      } catch (loginError) {
        console.error('Push login failed', loginError);
      }
    }, AUTH_ROUTE_PUSH_LOGIN_IDLE_TIMEOUT_MS);
  }, [
    currentUser,
    session?.session?.token,
    pushConfiguration?.selfHostedEnabled,
    registerPush,
    currentWorkspaceId,
    notificationAdmission,
  ]);

  useEffect(() => {
    if (!isNativeIOSAppShell()) {
      return;
    }
    const bridge = (window as Window & { __LODY_LIVE_ACTIVITY__?: LodyLiveActivityBridge })
      .__LODY_LIVE_ACTIVITY__;
    if (typeof bridge?.configurePermissionActions !== 'function') {
      return;
    }
    const convexSiteUrl = resolveLiveActivityPermissionActionsConvexSiteUrl();
    if (!convexSiteUrl) {
      console.error(
        'Failed to configure Live Activity permission actions: missing Convex site URL'
      );
      return;
    }
    const token = session?.session?.token;
    bridge
      .configurePermissionActions({
        ...(token ? { authToken: token } : {}),
        permissionActionsEnabled: notificationRuntime?.contentMode === 'plaintext',
        convexSiteUrl,
      })
      .catch((configureError: unknown) => {
        console.error('Failed to configure Live Activity permission actions', configureError);
      });
  }, [session?.session?.token, notificationRuntime?.contentMode]);

  if (confirmedUnauthenticated) {
    const currentPath = getAppCurrentPathWithSearch();
    return <BootNavigate to="/login" search={{ redirect: currentPath }} replace />;
  }

  if (hasLocalToken) {
    return <AuthedLayoutContent hasLocalToken={true} workspaceName={workspaceName} />;
  }

  if (!sessionSettled) {
    return (
      <BlockingWaitPlaceholder
        gate="session_loading"
        variant="boot"
        title={t('workspace.route.signingInTitle')}
        description={t('workspace.route.signingInDescription')}
      />
    );
  }

  if (isPending || isRetrying) {
    return (
      <BlockingWaitPlaceholder
        gate="session_loading"
        variant="boot"
        title={t('workspace.route.signingInTitle')}
        description={t('workspace.route.signingInDescription')}
      />
    );
  }

  if (error) {
    return (
      <RouteMessage
        gate="session_load_error"
        title={t('workspace.route.sessionLoadErrorTitle')}
        description={t('workspace.route.sessionLoadErrorDescription')}
      />
    );
  }

  if (!session?.user) {
    const currentPath = getAppCurrentPathWithSearch();
    return <BootNavigate to="/login" search={{ redirect: currentPath }} replace />;
  }

  return <AuthedLayoutContent hasLocalToken={false} workspaceName={workspaceName} />;
}

/**
 * Owns the dock-badge / Live Activity subscriptions (every session, presence and
 * its clock). A leaf that renders nothing, so their frequent updates re-render
 * only this component instead of the whole workspace layout.
 */
function LodyLiveActivityHost({ workspaceName }: { workspaceName: string }) {
  useLodyLiveActivity({ workspaceName });
  return null;
}

/** Billing preload is latency-only; its leaf contains a rejected query. */
function BillingOverviewPreloadHost() {
  const user = useAtomValue(userAtom);
  const { workspaceId } = useResolvedWorkspaceScope();
  return <BillingOverviewPreload workspaceId={user ? workspaceId : null} />;
}

function WorkspaceCloudMachinesWakeFlushHost() {
  useFlushPendingCloudMachineSendWakes();
  return null;
}

/** Keeps ready cloud machines always-online and flushes pending wakes for every workspace member. */
function WorkspaceCloudMachinesSyncHost() {
  useWorkspaceCloudMachinesSync();
  const { openSettings } = useOpenSettings();
  useWorkspaceCloudMachineProvisionNotifications({ onOpenSettings: openSettings });
  const cloudAccountAvailable = usePlatformCapability('cloudAccount');
  const convexAuth = useOptionalAuthenticatedConvex();
  if (!cloudAccountAvailable || !convexAuth?.isAuthenticated) {
    return null;
  }
  return <WorkspaceCloudMachinesWakeFlushHost />;
}

function AuthedLayoutContent({
  hasLocalToken,
  workspaceName,
}: {
  hasLocalToken: boolean;
  workspaceName: string;
}) {
  return (
    <>
      <LodyLiveActivityHost workspaceName={workspaceName} />
      <WorkspaceSyncStuckReporter />
      <BillingOverviewPreloadHost />
      <WorkspaceCloudMachinesSyncHost />
      <AuthedLayoutRoutes hasLocalToken={hasLocalToken} workspaceName={workspaceName} />
    </>
  );
}

function AuthedLayoutRoutes({
  hasLocalToken,
  workspaceName,
}: {
  hasLocalToken: boolean;
  workspaceName: string;
}) {
  const { t } = useTranslation();
  const {
    organizations,
    organizationsLoading,
    error: organizationsError,
    refetchOrganizations,
    refetchActiveOrganization,
  } = useOrganization({ targetSlug: workspaceName });
  const user = useAtomValue(userAtom);
  const { workspaceId: currentWorkspaceId } = useResolvedWorkspaceScope();
  const [orgSettled, setOrgSettled] = useState(!organizationsLoading);
  const [userSettled, setUserSettled] = useState(Boolean(user) && Boolean(currentWorkspaceId));
  useRecordWorkspaceDataReady(currentWorkspaceId ? workspaceName : null, user?.id ?? null);

  useEffect(() => {
    if (!organizationsLoading) {
      setOrgSettled(true);
    }
  }, [organizationsLoading]);

  useEffect(() => {
    if (user && currentWorkspaceId) {
      setUserSettled(true);
    }
  }, [currentWorkspaceId, user]);

  if (hasLocalToken) {
    if (orgSettled && organizations !== undefined && organizations.length === 0) {
      return <BootNavigate to="/workspace/create" replace />;
    }

    if (!currentWorkspaceId) {
      const waitKind = resolveWorkspaceDataWaitKind(workspaceName, user?.id ?? null);
      if (waitKind === 'cold-start') {
        return <WorkspaceDataWait kind={waitKind} />;
      }
      return (
        <PreloadedMainLayout workspaceReady={false}>
          <WorkspaceDataWait kind={waitKind} />
        </PreloadedMainLayout>
      );
    }

    return (
      <PreloadedMainLayout>
        <AuthenticatedWorkspaceContent showWorkspaceCheckout />
      </PreloadedMainLayout>
    );
  }

  if (!orgSettled || !userSettled) {
    return (
      <BlockingWaitPlaceholder
        gate="workspace_setup"
        variant="boot"
        title={t('workspace.route.loadingTitle')}
        description={t('workspace.route.setupLoadingDescription')}
      />
    );
  }

  if (organizationsError) {
    return (
      <RouteMessage
        gate="workspace_list_error"
        title={t('workspace.route.loadingWorkspacesErrorTitle')}
        description={t('workspace.route.loadingWorkspacesErrorDescription')}
        onRetry={() => {
          void refetchOrganizations();
          void refetchActiveOrganization();
        }}
      />
    );
  }

  if (organizationsLoading) {
    return (
      <BlockingWaitPlaceholder
        gate="workspace_list_loading"
        variant="boot"
        title={t('workspace.route.loadingWorkspacesTitle')}
        description={t('workspace.route.loadingWorkspacesDescription')}
      />
    );
  }

  if (organizations === undefined) {
    return (
      <RouteMessage
        gate="workspace_list_error"
        title={t('workspace.route.loadingWorkspacesErrorTitle')}
        description={t('workspace.route.loadingWorkspacesErrorDescription')}
        onRetry={() => {
          void refetchOrganizations();
          void refetchActiveOrganization();
        }}
      />
    );
  }

  if (organizations.length === 0) {
    return <BootNavigate to="/workspace/create" replace />;
  }

  if (!user || !currentWorkspaceId) {
    return (
      <BlockingWaitPlaceholder
        gate="workspace_setup"
        variant="boot"
        title={t('workspace.route.loadingTitle')}
        description={t('workspace.route.setupLoadingDescription')}
      />
    );
  }

  return (
    <PreloadedMainLayout>
      <AuthenticatedWorkspaceContent showWorkspaceCheckout />
    </PreloadedMainLayout>
  );
}
