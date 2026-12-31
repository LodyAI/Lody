import { localWorkspacesSupported } from '@/lib/app-composition';
import { assertGithubWorkspaceAccess } from '@/lib/github-workspace-admission';
import i18next from 'i18next';
import { normalizeSupportedLanguage } from '@lody/shared/language';
import { Effect } from 'effect';
import { makeAutomaticPairingRuntime } from '@lody/e2ee-client/automatic-pairing';
import { E2eeAutomaticPairingInbox } from '@/components/pages/e2ee-automatic-pairing';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { assertLegacyWorkspaceAccess } from '@/lib/legacy-workspace-admission';
import { e2eeAccessLoss } from '@/lib/e2ee-member-removal';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { useAtomValue, useStore } from 'jotai';
import { currentWorkspaceIdAtom, currentWorkspaceSlugAtom, userAtom } from '@/atoms';
import { workspaceContentModeAtom } from '@/atoms/workspace-content-mode';
import {
  getTelemetryRouteTarget,
  installWorkspaceTelemetryScope,
  suspendWorkspaceTelemetry,
} from '@/lib/posthog-privacy';
import {
  CLOUD_PLATFORM_CAPABILITIES,
  accountPairingErrorCode,
  createCapabilitySet,
  createCloudFsMemoryStoragePort,
  createStore,
  type CloudMemoryStoragePort,
  type PlatformProvider,
  type MutableStore,
  type E2eeRuntimeFactory,
  type PlatformE2eeWorkspaces,
  type PlatformSessionState,
  type WorkspaceSummary,
  type WorkspacesState,
} from '@lody/platform';
import { PlatformContext } from '@lody/platform/react';
import { useOrganization } from '@/hooks/useOrganization';
import { useOptionalAuthenticatedConvex } from '@/hooks/use-authenticated-convex';
import { useStableSession } from '@/hooks/useStableSession';
import { useAuthSignOut } from './convex-provider';
import { isElectronRenderer } from '@/lib/electron';
import { cloudPlatformApi, useCloudPlatformClient } from './cloud-platform-api';
import { accountPairingHints, withAccountPairingCode } from '@/lib/e2ee-account-pairing-ipc';
import { createCloudE2eeWorkspaces } from './cloud-e2ee-workspaces';
import { cloudOperations } from '@/lib/cloud-api-operations';
import type { E2eeWorkspaceRuntime } from '@lody/platform';
import { getElectronIpcBridgeOverride, getIpcServices } from '@/lib/electron-ipc-client';
import { installGitHubTokenPort } from '@/lib/github-token-port';
import { createCloudGitHubTokenPort } from './cloud-github-token-port';
import { installAttachmentWorkspaceAccess } from '@/lib/attachment-workspace-access';
import { readBootstrappedCurrentUser } from '@/lib/auth-bootstrap';
import { installCloudHttpPort } from '@/lib/cloud-http-port';
import { localAgentEnabledAtom } from '@/atoms/local-probe';
import { resolveCloudPlatformRuntimePolicy } from './cloud-platform-runtime-policy';
import { createCloudSessionAccess } from './cloud-session-access';
import { currentPairingDeviceName } from './e2ee-pairing-device';
import { mintAutomationControlProof } from '@/lib/automation-control-api';
import {
  getCanonicalCloudTransport,
  isCanonicalCloudUnsupportedError,
  type CanonicalAuthRetryParams,
  type CanonicalAuthRetryResult,
  type CanonicalCloudTransport,
  type CanonicalLedgerAuditParams,
  type CanonicalLedgerAuditResult,
  type CanonicalLedgerCompareParams,
  type CanonicalLedgerCompareResult,
  type CanonicalWorkspaceReconnectParams,
  type CanonicalWorkspaceReconnectResult,
  type CanonicalWorkspaceSelectParams,
  type CanonicalWorkspaceSelectResult,
} from './canonical-cloud-registry';

/**
 * Runs a canonical Spec §3.2 cloud/E2EE operation when a canonical transport
 * is registered. Falls back to `fallback` ONLY when the transport explicitly
 * reports `unsupported` (`'unsupported'`, JSON-RPC `-32601`, or `-32005` without
 * a conflicting wire code). Every other error propagates fail-closed.
 */
export async function tryCanonicalCloudOperation<TCanonical, TFallback = TCanonical>(
  canonical: (transport: CanonicalCloudTransport) => Promise<TCanonical>,
  fallback: () => Promise<TFallback>
): Promise<TCanonical | TFallback> {
  const transport = getCanonicalCloudTransport();
  if (!transport) {
    return await fallback();
  }
  try {
    return await canonical(transport);
  } catch (error) {
    if (isCanonicalCloudUnsupportedError(error)) {
      return await fallback();
    }
    throw error;
  }
}

export async function rejectMemberJoinViaCanonical(
  input: {
    readonly workspaceId: string;
    readonly requestId: string;
    readonly deviceId?: string;
    readonly observedKeyPackageVersion?: string;
  },
  fallback: () => Promise<{ state: 'rejected' }>
): Promise<{ state: 'rejected' }> {
  const deviceId = typeof input.deviceId === 'string' ? input.deviceId.trim() : '';
  const observedKeyPackageVersion =
    typeof input.observedKeyPackageVersion === 'string'
      ? input.observedKeyPackageVersion.trim()
      : '';
  if (!deviceId || !observedKeyPackageVersion) {
    return await fallback();
  }
  return await tryCanonicalCloudOperation(async (transport) => {
    const result = await transport.admissionDecide({
      workspaceId: input.workspaceId,
      requestId: input.requestId,
      deviceId,
      observedKeyPackageVersion,
      decision: 'reject',
    });
    if (
      result.workspaceId !== input.workspaceId ||
      result.requestId !== input.requestId ||
      result.decision !== 'reject' ||
      result.admitted !== false
    ) {
      throw new Error('e2ee_admission_reject_unconfirmed');
    }
    return { state: 'rejected' as const };
  }, fallback);
}

export async function selectWorkspaceViaCanonical<TFallback = CanonicalWorkspaceSelectResult>(
  params: CanonicalWorkspaceSelectParams,
  fallback: () => Promise<TFallback>
): Promise<CanonicalWorkspaceSelectResult | TFallback> {
  return await tryCanonicalCloudOperation(
    (transport) => transport.workspaceSelect(params),
    fallback
  );
}

export async function reconnectWorkspaceViaCanonical<TFallback = CanonicalWorkspaceReconnectResult>(
  params: CanonicalWorkspaceReconnectParams,
  fallback: () => Promise<TFallback>
): Promise<CanonicalWorkspaceReconnectResult | TFallback> {
  return await tryCanonicalCloudOperation(
    (transport) => transport.workspaceReconnect(params),
    fallback
  );
}

export async function retryAuthViaCanonical<TFallback = CanonicalAuthRetryResult>(
  params: CanonicalAuthRetryParams | undefined,
  fallback: () => Promise<TFallback>
): Promise<CanonicalAuthRetryResult | TFallback> {
  return await tryCanonicalCloudOperation((transport) => transport.authRetry(params), fallback);
}

export async function auditLedgerViaCanonical<TFallback = CanonicalLedgerAuditResult>(
  params: CanonicalLedgerAuditParams,
  fallback: () => Promise<TFallback>
): Promise<CanonicalLedgerAuditResult | TFallback> {
  return await tryCanonicalCloudOperation((transport) => transport.ledgerAudit(params), fallback);
}

export async function compareLedgerViaCanonical<TFallback = CanonicalLedgerCompareResult>(
  params: CanonicalLedgerCompareParams,
  fallback: () => Promise<TFallback>
): Promise<CanonicalLedgerCompareResult | TFallback> {
  return await tryCanonicalCloudOperation((transport) => transport.ledgerCompare(params), fallback);
}

const CLOUD_HTTP_PORT = {
  authBaseUrl: import.meta.env.VITE_CONVEX_SITE_URL || null,
  serverBaseUrl: import.meta.env.VITE_API_BASE_URL || null,
  mintAutomationControlProof,
} as const;

function toWorkspaceSummary(
  organization: {
    id: string;
    name: string;
    slug?: string | null;
    contentMode?: string;
    contentModeVersion?: number;
    cryptoOrgId?: string;
    genesisHash?: string;
    membershipId?: string;
  },
  role: string | undefined
): WorkspaceSummary {
  return {
    id: organization.id,
    name: organization.name,
    slug: organization.slug ?? null,
    role: role ?? 'member',
    ...(organization.contentMode === undefined ? {} : { contentMode: organization.contentMode }),
    ...(organization.contentModeVersion === undefined
      ? {}
      : { contentModeVersion: organization.contentModeVersion }),
    ...(organization.cryptoOrgId === undefined ? {} : { cryptoOrgId: organization.cryptoOrgId }),
    ...(organization.genesisHash === undefined ? {} : { genesisHash: organization.genesisHash }),
    ...(organization.membershipId === undefined ? {} : { membershipId: organization.membershipId }),
  };
}

/**
 * Cloud assembly for the shared frontend platform contract. Better Auth and
 * Convex remain behind this component in Phase 0; Phase 1 moves this file to
 * the closed `platform-cloud` package without changing open UI consumers.
 */
export function CloudPlatformProvider({
  children,
  createE2eeRuntime,
  prepareE2eeCreation,
  cloudMemory,
}: {
  children: ReactNode;
  createE2eeRuntime?: E2eeRuntimeFactory;
  prepareE2eeCreation?: PlatformE2eeWorkspaces['prepareCreation'];
  cloudMemory?: CloudMemoryStoragePort | null;
}) {
  const electron = isElectronRenderer();
  const cloudClient = useCloudPlatformClient();
  const localAgentEnabled = useAtomValue(localAgentEnabledAtom);
  const { syncMode: localAgentSyncMode } = resolveCloudPlatformRuntimePolicy({
    electron,
    localAgentEnabled,
  });
  const session = useStableSession();
  const hasAuthenticatedConvex = useOptionalAuthenticatedConvex() !== null;
  const signOut = useAuthSignOut();
  const [sessionStore] = useState(() => createStore<PlatformSessionState>({ status: 'loading' }));
  const [workspacesStore] = useState(() => createStore<WorkspacesState>({ status: 'loading' }));
  // Session refetches replace organization callbacks. Publish the committed
  // child's latest actions without replacing the platform object or its consumers.
  const organizationRef = useRef<ReturnType<typeof useOrganization> | null>(null);
  const atomStore = useStore();
  const telemetryLive = useRef({ session, hasAuthenticatedConvex });
  telemetryLive.current = { session, hasAuthenticatedConvex };
  useEffect(() => {
    const uninstall = installWorkspaceTelemetryScope(() => {
      const live = telemetryLive.current;
      const organization = organizationRef.current;
      if (
        !live.hasAuthenticatedConvex ||
        live.session.isPending ||
        live.session.isRetrying ||
        live.session.isOptimistic ||
        !organization ||
        organization.error ||
        !organization.activeOrganization
      )
        return null;
      const identity = sessionStore.get();
      const mode = atomStore.get(workspaceContentModeAtom);
      const target = getTelemetryRouteTarget();
      if (
        identity.status !== 'authenticated' ||
        live.session.data?.user?.id !== identity.user.id ||
        organization.activeOrganization.id !== mode?.workspaceId ||
        ('contentMode' in organization.activeOrganization &&
          organization.activeOrganization.contentMode !== undefined &&
          String(organization.activeOrganization.contentMode) !== 'plaintext') ||
        atomStore.get(userAtom)?.id !== identity.user.id ||
        !target ||
        mode?.accountId !== identity.user.id ||
        mode.workspaceSlug !== target ||
        atomStore.get(currentWorkspaceSlugAtom) !== target ||
        atomStore.get(currentWorkspaceIdAtom) !== mode.workspaceId ||
        !mode.descriptor ||
        !('contentMode' in mode.descriptor) ||
        mode.descriptor.contentMode !== 'plaintext'
      )
        return null;
      const listed = workspacesStore.get();
      if (
        listed.status !== 'ready' ||
        listed.activeWorkspaceId !== mode.workspaceId ||
        listed.workspaces.some(
          (item) => item.id === mode.workspaceId && item.contentMode === 'e2ee'
        )
      )
        return null;
      return JSON.stringify([identity.user.id, mode.workspaceId, target]);
    });
    return uninstall;
  }, [atomStore, sessionStore, workspacesStore]);
  useLayoutEffect(
    () =>
      installGitHubTokenPort(
        createCloudGitHubTokenPort((workspaceId) =>
          assertGithubWorkspaceAccess(
            {
              workspaceId,
              platformKind: 'cloud',
              mode: atomStore.get(workspaceContentModeAtom),
              runtime: atomStore.get(activeWorkspaceRuntimeAtom),
              accountId: atomStore.get(userAtom)?.id ?? null,
              currentWorkspaceId: atomStore.get(currentWorkspaceIdAtom),
              routeSlug: atomStore.get(currentWorkspaceSlugAtom),
              workspacesState: workspacesStore.get(),
            },
            'github:getOperationAccessTokenByRepoNameForClient'
          )
        )
      ),
    [atomStore, workspacesStore]
  );
  const [uninstallCloudHttpPort] = useState(() => installCloudHttpPort(CLOUD_HTTP_PORT));

  useEffect(() => uninstallCloudHttpPort, [uninstallCloudHttpPort]);

  useEffect(() => {
    if (session.loginReplaced) {
      sessionStore.set({ status: 'unauthenticated' });
      return;
    }
    if (session.isPending || session.isRetrying || session.isOptimistic) {
      const localAccountId = session.confirmedUnauthenticated ? undefined : session.data?.user?.id;
      sessionStore.set({ status: 'loading', ...(localAccountId ? { localAccountId } : {}) });
      return;
    }
    const user = session.data?.user;
    if (!user) {
      sessionStore.set({
        status: 'unauthenticated',
        ...(session.error && !session.confirmedUnauthenticated ? { uncertain: true as const } : {}),
      });
      return;
    }
    sessionStore.set({
      status: 'authenticated',
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        image: user.image,
      },
    });
  }, [
    session.data?.user,
    session.error,
    session.confirmedUnauthenticated,
    session.isOptimistic,
    session.isPending,
    session.isRetrying,
    session.loginReplaced,
    sessionStore,
  ]);

  const readOrganization = useCallback(() => {
    if (!organizationRef.current) {
      throw new Error('Cloud workspace operations require AuthenticatedConvexProvider');
    }
    return organizationRef.current;
  }, []);
  const signOutRef = useRef(signOut);
  signOutRef.current = signOut;

  // Borrow the application's port; never acquire host resources during render.
  // Standalone anonymous login has no authenticated context or host dependency.
  const portableRuntime = useMemo(() => {
    if (electron || !hasAuthenticatedConvex || !createE2eeRuntime) return undefined;
    return createE2eeRuntime({
      session: {
        get: () => sessionStore.get(),
        subscribe: (listener) => sessionStore.subscribe(listener),
      },
    });
  }, [createE2eeRuntime, electron, hasAuthenticatedConvex, sessionStore]);

  const bridge = electron ? getElectronIpcBridgeOverride() : null;
  const baseE2eeWorkspaces = useMemo(() => {
    const native = electron ? getIpcServices()?.e2ee : undefined;
    const command = <T,>(ws: string, op: string, fields = {}): Promise<T> =>
      bridge?.privateSessions
        ? (bridge.invoke('e2ee.privateSession', ws, { op, ...fields }) as Promise<T>)
        : Promise.reject(new Error('private_session_unavailable'));
    type Directory = { member: string; sessions: string[] };
    const directories = new Map<string, { until: number; result: Promise<Directory> }>();
    const sending = new Set<string>();
    const account = () => {
      const auth = sessionStore.get();
      return auth.status === 'authenticated' ? auth.user.id : undefined;
    };
    // Revisit each user version and machine to pick up newly admitted devices.
    // Rust skips recipients with a local receipt. Delivery never holds a write.
    const deliver = (user: string | undefined, ws: string, session: string) => {
      if (!user || user !== account()) return;
      // The first 100 characters bind the member, version and machine, before the random salt.
      const key = JSON.stringify([user, ws, session.slice(0, 100)]);
      if (sending.has(key)) return;
      sending.add(key);
      void command(ws, 'deliver', { session })
        .catch(() => {})
        .finally(() => sending.delete(key));
    };
    const privateMethods: Partial<
      Pick<
        E2eeWorkspaceRuntime,
        | 'preparePrivateConversation'
        | 'privateRole'
        | 'privateDirectory'
        | 'privateSharing'
        | 'setPrivateSharing'
      >
    > = bridge?.privateSessions
      ? {
          preparePrivateConversation: async (ws, machineId) => {
            const user = account();
            const session = await command<string>(ws, 'prepare', { machineId });
            deliver(user, ws, session);
            return session;
          },
          privateRole: async (ws, session) => {
            const user = account();
            const role = await command<'owner' | 'reader'>(ws, 'role', { session });
            if (role === 'owner') deliver(user, ws, session);
            return role;
          },
          privateDirectory: (ws) => {
            const user = account();
            if (!user) return Promise.reject(new Error('private_session_unavailable'));
            const key = JSON.stringify([user, ws]);
            const cached = directories.get(key);
            if (cached && cached.until > Date.now()) return cached.result;
            void command(ws, 'resume').catch(() => {});
            const result = command<Directory>(ws, 'directory');
            directories.set(key, { until: Date.now() + 30_000, result });
            void result.catch(() => {
              if (directories.get(key)?.result === result) directories.delete(key);
            });
            return result;
          },
          privateSharing: (ws, session) => command(ws, 'sharing', { session }),
          setPrivateSharing: (ws, session, expected, audience) =>
            command(ws, 'save', { session, expected, audience }),
        }
      : {};
    return createCloudE2eeWorkspaces({
      session: () => sessionStore.get(),
      ...(prepareE2eeCreation ? { prepareCreation: prepareE2eeCreation } : {}),
      ...(native
        ? {
            prepareCreation: (request) => native.prepareCreation(request),
            runtime: {
              ...privateMethods,
              createMemberInvitation: (input) => native.createMemberInvitation(input),
              prepareMemberJoin: (offer, options) => native.prepareMemberJoin(offer, options),
              pendingMemberJoin: (workspaceId) => native.pendingMemberJoin(workspaceId),
              cancelPendingMemberJoin: (workspaceId, expectedRequestId) =>
                native.cancelPendingMemberJoin(workspaceId, expectedRequestId),
              memberJoinRequests: (workspaceId) => native.memberJoinRequests(workspaceId),
              approveMemberJoin: (workspaceId, requestId, mode, keyPackageHex) =>
                native.approveMemberJoin(workspaceId, requestId, mode, keyPackageHex),
              memberKeyDeliveries: (workspaceId) => native.memberKeyDeliveries(workspaceId),
              retryMemberKeyDelivery: (workspaceId, requestId) =>
                native.retryMemberKeyDelivery(workspaceId, requestId),
              rejectMemberJoin: (workspaceId, requestId) =>
                rejectMemberJoinViaCanonical({ workspaceId, requestId }, () =>
                  native.rejectMemberJoin(workspaceId, requestId)
                ),
              revokeMemberInvitation: (workspaceId, token) =>
                native.revokeMemberInvitation(workspaceId, token),
              claimMemberJoin: (workspaceId, requestId, recoveryAnchor) =>
                native.claimMemberJoin(workspaceId, requestId, recoveryAnchor),
              personalPairingOffer: (workspaceId) => native.personalPairingOffer(workspaceId),
              preparePersonalJoin: (offer) => native.preparePersonalJoin(offer),
              pendingPersonalJoin: (workspaceId) => native.pendingPersonalJoin(workspaceId),
              inspectPersonalJoin: (workspaceId, pairingSessionId) =>
                native.inspectPersonalJoin(workspaceId, pairingSessionId),
              approvePersonalJoin: (workspaceId, pairingSessionId) =>
                native.approvePersonalJoin(workspaceId, pairingSessionId),
              claimPersonalJoin: (workspaceId, pairingSessionId) =>
                native.claimPersonalJoin(workspaceId, pairingSessionId),
              cancelPersonalJoin: (workspaceId, pairingSessionId) =>
                native.cancelPersonalJoin(workspaceId, pairingSessionId),
              requestAccountPairing: (input) => {
                const allHints = accountPairingHints(workspacesStore.get());
                const targetWorkspaceId = input.workspace?.workspaceId ?? input.workspaceId;
                const matchedHint = targetWorkspaceId
                  ? allHints.find((item) => item.workspaceId === targetWorkspaceId)
                  : undefined;
                const hints = input.workspace
                  ? [matchedHint ? { ...matchedHint, ...input.workspace } : input.workspace]
                  : allHints;
                return withAccountPairingCode(
                  native.requestAccountPairing(
                    {
                      pairingString: input.pairingString,
                      expiresAt: input.expiresAt,
                      preserveExisting: input.preserveExisting,
                      workspaceId: targetWorkspaceId,
                      primaryWorkspace: input.primaryWorkspace,
                    },
                    hints
                  )
                );
              },
              accountPairingRequest: () =>
                withAccountPairingCode(
                  native.accountPairingRequest(accountPairingHints(workspacesStore.get()))
                ),
              cancelAccountPairing: (input) =>
                withAccountPairingCode(native.cancelAccountPairing(input)),
              accountPairingCode: () => withAccountPairingCode(native.accountPairingCode()),
              inspectAccountPairing: (pairingString) =>
                withAccountPairingCode(
                  native.inspectAccountPairing(
                    pairingString,
                    accountPairingHints(workspacesStore.get())
                  )
                ),
              approveAccountPairing: (input) =>
                withAccountPairingCode(
                  native.approveAccountPairing(input, accountPairingHints(workspacesStore.get()))
                ),
              declineAccountPairing: (input) =>
                withAccountPairingCode(
                  native.declineAccountPairing(input, accountPairingHints(workspacesStore.get()))
                ),
              ownerRemovalRotatesKey: bridge?.ownerRemovalRotatesKey === true,
              removeMember: (workspaceId, membershipId) =>
                native.removeMember(workspaceId, membershipId),
              setMemberRole: (workspaceId, membershipId, role) =>
                native.setMemberRole(workspaceId, membershipId, role),
              transferOwnership: (workspaceId, membershipId) =>
                native.transferOwnership(workspaceId, membershipId),

              beginRemoteMachinePairing: (workspaceId) =>
                native.beginRemoteMachinePairing(workspaceId),
              inspectRemoteMachinePairing: (workspaceId, pairingSessionId) =>
                native.inspectRemoteMachinePairing(workspaceId, pairingSessionId),
              approveRemoteMachinePairing: (workspaceId, pairingSessionId, summary) =>
                native.approveRemoteMachinePairing(workspaceId, pairingSessionId, summary),
              cancelRemoteMachinePairing: (workspaceId, pairingSessionId) =>
                native.cancelRemoteMachinePairing(workspaceId, pairingSessionId),
              prepareLocalAgent: (workspaceId) => native.prepareLocalAgent(workspaceId),
              admitLocalAgent: (workspaceId, pairingSessionId) =>
                native.admitLocalAgent(workspaceId, pairingSessionId),
              managementState: (workspaceId) => native.managementState(workspaceId),
              updateKeys: (workspaceId) => native.updateKeys(workspaceId),
              revokeDevice: (workspaceId, signingPublicKey, confirmation) =>
                native.revokeDevice(workspaceId, signingPublicKey, confirmation),
              revokeDeviceAndRotate: (workspaceId, signingPublicKey) =>
                native.revokeDeviceAndRotate(workspaceId, signingPublicKey),
              refresh: (workspaceId, options) => native.refresh(workspaceId, options),
              contentStreamsToken: (workspaceId, rejectedToken, rpcOnly) =>
                native.contentStreamsToken(workspaceId, rejectedToken, rpcOnly),
              ...(typeof native.contentStreamGcToken === 'function'
                ? {
                    contentStreamGcToken: (workspaceId, rejectedToken) =>
                      native.contentStreamGcToken!(workspaceId, rejectedToken),
                  }
                : {}),
              prepareFeatureRpc: (workspaceId, input) =>
                native.prepareFeatureRpc(workspaceId, input),
              acceptFeatureRpcResponse: (workspaceId, input, frame) =>
                native.acceptFeatureRpcResponse(workspaceId, input, frame),
              readMachineSharing: (workspaceId, machineId) =>
                native.readMachineSharing(workspaceId, machineId),
              updateMachineSharing: (workspaceId, machineId, generation, requestId, change) =>
                native.updateMachineSharing(workspaceId, machineId, generation, requestId, change),
              prepareDispatch: (workspaceId, machineId, input) =>
                native.prepareDispatch(workspaceId, machineId, input),
              signScheduleDeclaration: (workspaceId, document, manualRunKey) =>
                native.signScheduleDeclaration(workspaceId, document, manualRunKey),
              ...(native.signForkClaimResolution
                ? {
                    signForkClaimResolution: (workspaceId, input) =>
                      native.signForkClaimResolution!(workspaceId, input),
                  }
                : {}),
              signPermissionResponse: (workspaceId, input) =>
                native.signPermissionResponse(workspaceId, input),
              acceptDispatchResponse: (workspaceId, machineId, input, frame) =>
                native.acceptDispatchResponse(workspaceId, machineId, input, frame),
              irohPath: (workspaceId, machineId) => native.irohPath(workspaceId, machineId),
              irohReady: (workspaceId, machineId) => native.irohReady(workspaceId, machineId),
              irohCall: (workspaceId, machineId, envelope, timeoutMs) =>
                native.irohCall(workspaceId, machineId, envelope, timeoutMs),
              seal: (workspaceId, input) => native.seal(workspaceId, input),
              openContent: (workspaceId, input) => native.openContent(workspaceId, input),
              account: (options) => native.account(options),
              resetIdentity: (request) => {
                const liveSession = sessionStore.get();
                const expectedAccountId =
                  request.expectedAccountId ??
                  (liveSession.status === 'authenticated' ? liveSession.user.id : undefined);
                return native.resetIdentity(
                  expectedAccountId ? { ...request, expectedAccountId } : request
                );
              },
              resetLocalAgent: (request) => native.resetLocalAgent(request),
              recordCreated: (request) => native.recordCreated(request),
              open: (workspaceId, observed, expectedAccountId) =>
                native.open(workspaceId, observed, expectedAccountId),
              close: (workspaceId, expectedAccountId, readerOwner) =>
                native.close(workspaceId, expectedAccountId, readerOwner),
              readIdentity: (input) => native.readIdentity(input),
              status: (workspaceId) => native.status(workspaceId),
              upgradeHalt: (workspaceId) => native.upgradeHalt(workspaceId),
              ingestLedgerRecords: (workspaceId, page) =>
                native.ingestLedgerRecords(workspaceId, page),
              ledgerView: (workspaceId) => native.ledgerView(workspaceId),
            },
          }
        : portableRuntime
          ? { runtime: portableRuntime }
          : {}),
      remote: {
        reportDeviceProfile: (request) =>
          cloudClient.mutation(cloudOperations.e2eeWorkspaces.reportDeviceProfile, request),
        subscribeLedgerHead: (request, changed, failed) =>
          cloudClient.subscribeValue(
            cloudOperations.e2eeWorkspaces.ledgerHead,
            request,
            changed,
            failed
          ),
        memberProfiles: (request) =>
          cloudClient.query(cloudOperations.e2eeWorkspaces.memberProfiles, request),
        create: (request) => cloudClient.action(cloudOperations.e2eeWorkspaces.create, request),
        deleteWorkspace: (request) =>
          cloudClient.action(cloudOperations.e2eeWorkspaces.deleteWorkspace, request),
        describe: (request) => cloudClient.query(cloudOperations.e2eeWorkspaces.describe, request),
        history: (request) => cloudClient.action(cloudOperations.e2eeWorkspaces.history, request),
      },
      onWorkspaceCreated: (workspace) => {
        const current = workspacesStore.get();
        if (
          current.status !== 'ready' ||
          current.workspaces.some((item) => item.id === workspace.id)
        )
          return;
        workspacesStore.set({
          ...current,
          workspaces: [...current.workspaces, toWorkspaceSummary(workspace, 'owner')],
        });
      },
      refreshWorkspaces: async () => {
        await readOrganization().refetchOrganizations();
      },
    });
  }, [
    bridge,
    cloudClient,
    electron,
    portableRuntime,
    prepareE2eeCreation,
    readOrganization,
    sessionStore,
    workspacesStore,
  ]);

  const automaticPairing = useMemo(() => {
    const runtime = baseE2eeWorkspaces.runtime;
    if (!runtime?.requestAccountPairing || !runtime.accountPairingRequest) return undefined;
    const io = <A,>(work: () => Promise<A>) =>
      Effect.tryPromise({
        try: work,
        catch: (cause) => {
          const data = cause && typeof cause === 'object' && 'data' in cause ? cause.data : null;
          const remote = data && typeof data === 'object' && 'code' in data ? data.code : null;
          const code =
            remote === 'e2ee_account_pairing_disabled'
              ? 'pairing-unavailable'
              : typeof remote === 'string'
                ? remote.replace(/^e2ee_/, '')
                : null;
          const known = accountPairingErrorCode({ code });
          return known
            ? Object.assign(new Error(`e2ee_${known}`, { cause }), { code: known })
            : cause;
        },
      });
    return makeAutomaticPairingRuntime({
      runtime,
      account: () => {
        const state = sessionStore.get();
        if (state.status === 'authenticated') return state.user.id;
        return session.data?.user?.id ?? atomStore.get(userAtom)?.id ?? null;
      },
      workspaces: () => accountPairingHints(workspacesStore.get()),
      deviceName: currentPairingDeviceName(Boolean(electron)),
      // A visible but unfocused window (another app in front, a second screen) still
      // answers; only a hidden window falls back to the system notification.
      canPresent: () => document.visibilityState === 'visible',
      accessLoss: e2eeAccessLoss,
      notifyPending: (id) => {
        if (!electron) return;
        void getIpcServices()
          ?.notifications.showDevicePairingRequest({
            requestId: id,
            language:
              normalizeSupportedLanguage(i18next.resolvedLanguage ?? i18next.language) ?? 'en',
          })
          .catch(() => {});
      },
      crypto: globalThis.crypto,
      run: (work) => Effect.runPromise(work),
      relay: {
        subscribe: (changed) =>
          cloudClient.subscribe(cloudOperations.e2eeAutomaticPairing.pending, {}, changed),
        subscribeRead: (id, changed) =>
          cloudClient.subscribe(cloudOperations.e2eeAutomaticPairing.read, { id }, changed),
        pending: () =>
          io(() => cloudClient.query(cloudOperations.e2eeAutomaticPairing.pending, {})),
        read: (id) =>
          io(() => cloudClient.query(cloudOperations.e2eeAutomaticPairing.read, { id })),
        exchange: (command) =>
          io(() => cloudClient.mutation(cloudOperations.e2eeAutomaticPairing.exchange, command)),
      },
    });
  }, [
    atomStore,
    baseE2eeWorkspaces,
    cloudClient,
    electron,
    sessionStore,
    workspacesStore,
    session.data?.user?.id,
  ]);
  useEffect(() => () => automaticPairing?.disposeAutomaticPairing(), [automaticPairing]);
  const e2eeWorkspaces = useMemo(
    () =>
      automaticPairing && baseE2eeWorkspaces.runtime
        ? {
            ...baseE2eeWorkspaces,
            runtime: {
              ...baseE2eeWorkspaces.runtime,
              ...automaticPairing,
              // A hint only: the host still claims and verifies through its own relay.
              subscribeAccountPairingRequest: (lookupId: string, changed: () => void) =>
                /^[0-9a-f]{32}$/.test(lookupId)
                  ? cloudClient.subscribe(
                      cloudOperations.e2eeAccountPairing.claim,
                      { lookupId },
                      changed
                    )
                  : () => {},
              // A hint only: the host still reads and verifies the request itself.
              subscribeAccountPairingApproval: (lookupId: string, changed: () => void) =>
                /^[0-9a-f]{32}$/.test(lookupId)
                  ? cloudClient.subscribe(
                      cloudOperations.e2eeAccountPairing.read,
                      { lookupId },
                      changed
                    )
                  : () => {},
              ...(baseE2eeWorkspaces.runtime.accountApproval
                ? {
                    // A hint only: the host still reads and verifies pending requests itself.
                    subscribePendingMemberRequests: (workspaceId: string, changed: () => void) => {
                      const openApproval = baseE2eeWorkspaces.runtime?.accountApproval;
                      if (!openApproval || !workspaceId) return () => {};
                      const owner = sessionStore.get();
                      const accountId = owner.status === 'authenticated' ? owner.user.id : null;
                      let disposed = false;
                      let unsubscribe: (() => void) | undefined;
                      void (async () => {
                        let approvalSession:
                          | Awaited<ReturnType<NonNullable<typeof openApproval>>>
                          | undefined;
                        try {
                          approvalSession = await openApproval(workspaceId);
                          const access = await approvalSession.access();
                          if (disposed) return;
                          const current = sessionStore.get();
                          if (
                            accountId !== null &&
                            (current.status !== 'authenticated' || current.user.id !== accountId)
                          )
                            return;
                          unsubscribe = cloudClient.subscribe(
                            cloudOperations.e2eeMembers.pending,
                            access,
                            changed
                          );
                        } catch {
                          /* Untrusted wakeup hint; callers keep their polling fallback. */
                        } finally {
                          await approvalSession?.release().catch(() => {});
                        }
                      })();
                      return () => {
                        disposed = true;
                        unsubscribe?.();
                      };
                    },
                  }
                : {}),
            },
          }
        : baseE2eeWorkspaces,
    [automaticPairing, baseE2eeWorkspaces, cloudClient, sessionStore]
  );

  const sessionAccess = useMemo(
    () =>
      createCloudSessionAccess({
        client: cloudClient,
        runtime: e2eeWorkspaces.runtime,
        assertScope: (workspaceId) => {
          const runtime = atomStore.get(activeWorkspaceRuntimeAtom);
          const accountId = atomStore.get(userAtom)?.id ?? runtime?.accountId;
          const identity = sessionStore.get();
          if (
            !runtime ||
            !accountId ||
            runtime.workspaceId !== workspaceId ||
            atomStore.get(currentWorkspaceIdAtom) !== workspaceId ||
            (runtime.accountId && runtime.accountId !== accountId) ||
            (identity.status === 'authenticated' && identity.user.id !== accountId) ||
            (identity.status === 'unauthenticated' && !identity.uncertain)
          )
            throw new Error('session_access_scope_changed');
          if (runtime.contentMode !== 'e2ee')
            assertLegacyWorkspaceAccess({
              workspaceId,
              platformKind: 'cloud',
              mode: atomStore.get(workspaceContentModeAtom),
              runtime,
              accountId,
              currentWorkspaceId: atomStore.get(currentWorkspaceIdAtom),
              routeSlug: atomStore.get(currentWorkspaceSlugAtom),
              workspacesState: workspacesStore.get(),
            });
          return { encrypted: runtime.contentMode === 'e2ee', accountId, token: runtime };
        },
      }),
    [cloudClient, e2eeWorkspaces, atomStore, sessionStore, workspacesStore]
  );

  const resolvedCloudMemory = useMemo<CloudMemoryStoragePort | null>(() => {
    if (cloudMemory !== undefined) return cloudMemory;
    if (!CLOUD_HTTP_PORT.authBaseUrl) return null;
    return createCloudFsMemoryStoragePort({
      apiBaseUrl: CLOUD_HTTP_PORT.authBaseUrl,
      getBearerToken: () => {
        const live = telemetryLive.current;
        if (
          !live.hasAuthenticatedConvex ||
          live.session.loginReplaced ||
          live.session.confirmedUnauthenticated
        ) {
          return null;
        }
        return live.session.data?.session?.token ?? null;
      },
    });
  }, [cloudMemory]);

  const provider = useMemo<PlatformProvider>(
    () => ({
      kind: 'cloud',
      identity: {
        session: sessionStore,
        signOut: () => signOutRef.current(),
      },
      e2eeWorkspaces,
      sessionAccess,
      workspaces: {
        state: workspacesStore,
        retry: async () => {
          await retryAuthViaCanonical(undefined, async () => undefined);
          await Promise.all([
            readOrganization().refetchOrganizations(),
            readOrganization().refetchActiveOrganization(),
          ]);
        },
        setActive: async (workspaceId) => {
          const current = workspacesStore.get();
          if (current.status === 'ready' && current.activeWorkspaceId === workspaceId) {
            await readOrganization().activateOrganization(workspaceId);
            return;
          }
          const resume = suspendWorkspaceTelemetry();
          try {
            await readOrganization().activateOrganization(workspaceId);
          } catch (error) {
            resume();
            throw error;
          }
        },
        updateSlug: async (workspaceId, slug) => {
          const updated = await readOrganization().updateOrganization(workspaceId, { slug });
          if (!updated) {
            throw new Error('Cloud workspace update returned no workspace');
          }
          const { activeOrganization, role } = readOrganization();
          return toWorkspaceSummary(
            updated,
            updated.id === activeOrganization?.id ? role : undefined
          );
        },
        create: async (input) => {
          const created = await readOrganization().createOrganization(input.name, input.slug);
          if (!created) {
            throw new Error('Cloud workspace creation returned no workspace');
          }
          return toWorkspaceSummary(created, 'owner');
        },
      },
      cloudMemory: resolvedCloudMemory,
      capabilities: createCapabilitySet([
        ...CLOUD_PLATFORM_CAPABILITIES.list(),
        ...(localWorkspacesSupported() ? (['localWorkspaces'] as const) : []),
      ]),
      cloudApi: cloudPlatformApi,
      sync: {
        mode: localAgentSyncMode,
      },
    }),
    [
      e2eeWorkspaces,
      resolvedCloudMemory,
      sessionAccess,
      localAgentSyncMode,
      readOrganization,
      sessionStore,
      workspacesStore,
    ]
  );

  useLayoutEffect(
    () =>
      installAttachmentWorkspaceAccess(provider, {
        pendingAccountId: () => {
          const live = telemetryLive.current.session;
          if (live.confirmedUnauthenticated) return null;
          return (
            live.data?.user?.id ??
            (live.hasLocalToken ? (readBootstrappedCurrentUser()?.id ?? null) : null)
          );
        },
        refreshSession: () => {
          const live = telemetryLive.current.session;
          if (
            !live.isPending &&
            !live.confirmedUnauthenticated &&
            (live.isOptimistic || live.isRetrying || Boolean(live.error && !live.data?.user))
          ) {
            void Promise.resolve(live.refetch?.()).catch(() => {});
          }
        },
      }),
    [provider]
  );

  return (
    <PlatformContext.Provider value={provider}>
      <CloudWorkspaceBridge organizationRef={organizationRef} workspacesStore={workspacesStore} />
      <E2eeAutomaticPairingInbox
        accountKey={session.data?.user?.id ?? 'signed-out'}
        runtime={e2eeWorkspaces.runtime}
      >
        {children}
      </E2eeAutomaticPairingInbox>
    </PlatformContext.Provider>
  );
}

type CloudWorkspaceBridgeProps = {
  organizationRef: RefObject<ReturnType<typeof useOrganization> | null>;
  workspacesStore: MutableStore<WorkspacesState>;
};

// Standalone login has session/Convex contexts but no authenticated-query context.
// Keep the optional boundary outside the component that invokes protected hooks.
function CloudWorkspaceBridge(props: CloudWorkspaceBridgeProps) {
  const auth = useOptionalAuthenticatedConvex();
  return auth ? <AuthenticatedCloudWorkspaceBridge {...props} /> : null;
}

function AuthenticatedCloudWorkspaceBridge({
  organizationRef,
  workspacesStore,
}: CloudWorkspaceBridgeProps) {
  const organization = useOrganization();
  useLayoutEffect(() => {
    organizationRef.current = organization;
  });
  useEffect(
    () => () => {
      organizationRef.current = null;
      workspacesStore.set({ status: 'loading' });
    },
    [organizationRef, workspacesStore]
  );

  useEffect(() => {
    if (organization.organizationsError) {
      workspacesStore.set({
        status: 'error',
        message:
          organization.organizationsError instanceof Error
            ? organization.organizationsError.message
            : 'Failed to load workspaces',
      });
      return;
    }
    if (!organization.organizations) {
      workspacesStore.set({ status: 'loading' });
      return;
    }
    workspacesStore.set({
      status: 'ready',
      workspaces: organization.organizations.map((item) =>
        toWorkspaceSummary(
          item,
          item.id === organization.activeOrganization?.id ? organization.role : undefined
        )
      ),
      activeWorkspaceId: organization.activeOrganization?.id ?? null,
      ...(organization.encryptedDirectoryPending ? { incomplete: true as const } : {}),
    });
  }, [
    organization.activeOrganization?.id,
    organization.encryptedDirectoryPending,
    organization.organizations,
    organization.organizationsError,
    organization.role,
    workspacesStore,
  ]);

  return null;
}
