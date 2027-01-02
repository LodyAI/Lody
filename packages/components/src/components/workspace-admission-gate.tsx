import { runtimeInitializingAtom } from '@/atoms/control-connection';
import { useE2eeAccountId } from '@/lib/e2ee-account';
import * as stylex from '@stylexjs/stylex';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from '@tanstack/react-router';
import { useAtomValue, useSetAtom } from 'jotai';
import { usePlatform } from '@lody/platform/react';
import { Button } from '@lody/ui/button';
import { space } from '@lody/ui/tokens/scales.stylex';
import { BootNavigate } from '@/components/boot-navigate';
import { RouteMessage } from '@/components/route-message';
import { BlockingWaitPlaceholder } from '@/components/blocking-wait-placeholder';
import { currentWorkspaceIdAtom, userAtom } from '@/atoms';
import { isListedEncryptedWorkspace } from '@/components/e2ee/encrypted-workspace-mark';
import {
  getPreferredOrdinaryWorkspaceSlug,
  isNavigableWorkspaceSlug,
  readPreferredWorkspaceSlug,
} from '@/lib/workspace';
import { e2eeWorkspaceCreationFeatureEnabledAtom } from '@/atoms/settings';
import { workspaceContentModeAtom } from '@/atoms/workspace-content-mode';
import {
  runtimeAtom,
  workspaceModeAdmissionRetryAtom,
  workspaceRuntimeInitFailureAtom,
  type WorkspaceRuntimeInitFailure,
} from '@/atoms/runtime';
import { WorkspaceModeAdmissionTimeoutError } from '../providers/workspace-mode-admission';
import {
  E2eeClientUpgradeRequiredError,
  E2eeWebAssemblyUnavailableError,
} from '../providers/cloud-e2ee-workspaces';
import {
  E2eeLocalEvidenceConflictError,
  E2eeLocalEvidenceCorruptError,
  findSavedE2eeCreation,
  hasPendingE2eeCreationForSlug,
  readWorkspaceModeEvidence,
  readWorkspaceModeProof,
  repairUnreadableE2eeCaches,
  recoverE2eeWorkspaceIdentity,
} from '@/lib/e2ee-workspace-storage';
import { isWebBrowserStorageRuntime, safeStorage } from '@/lib/e2ee-actionable-failure';

function admissionFailureHelp(errorType: string): string {
  switch (errorType) {
    case WorkspaceModeAdmissionTimeoutError.name:
      return 'e2ee.mode.timedOutHelp';
    case E2eeLocalEvidenceCorruptError.name:
      return 'e2ee.mode.localCorruptHelp';
    case E2eeLocalEvidenceConflictError.name:
      return 'e2ee.mode.localConflictHelp';
    case E2eeClientUpgradeRequiredError.name:
      return 'e2ee.mode.upgradeHelp';
    case E2eeWebAssemblyUnavailableError.name:
      return 'e2ee.failure.wasmUnavailable.body';
    default:
      return 'e2ee.mode.failedHelp';
  }
}

/** Encryption is invisible until the user could have met it: the workspace is
 * known to be encrypted, or the developer encrypted-creation option is on. */
function showsEncryptionDetail(
  failure: WorkspaceRuntimeInitFailure,
  encryptedCreationEnabled: boolean
): boolean {
  return Boolean(
    failure.modeAdmission && (failure.modeAdmission.knownEncrypted || encryptedCreationEnabled)
  );
}

const WAIT_BACK_DELAY_MS = 6_000;
const noopSubscribe = () => () => {};
const getUndefinedSnapshot = () => undefined;

const styles = stylex.create({
  failureShell: { position: 'relative' },
  failureBack: {
    position: 'fixed',
    top: `calc(${space[4]} + env(safe-area-inset-top, 0px))`,
    insetInlineStart: space[4],
    zIndex: 1,
  },
  waitBack: {
    animationName: stylex.keyframes({
      from: { opacity: 0 },
      to: { opacity: 1 },
    }),
    animationDuration: '200ms',
    animationTimingFunction: 'ease-out',
    animationFillMode: 'both',
  },
});

function hasVerifiedLocalOrdinaryModeProof(input: {
  accountId: string | null;
  workspaceId: string | null;
  workspaceSlug: string;
  workspacesState:
    | ReturnType<NonNullable<ReturnType<typeof usePlatform>['workspaces']>['state']['get']>
    | undefined;
}): boolean {
  const { accountId, workspaceId, workspaceSlug, workspacesState } = input;
  if (!accountId || !workspaceId) return false;
  if (
    workspacesState?.status === 'ready' &&
    workspacesState.workspaces.some(
      (item) =>
        (item.slug === workspaceSlug || item.id === workspaceId) && isListedEncryptedWorkspace(item)
    )
  ) {
    return false;
  }
  const storage = safeStorage();
  if (!storage) return false;
  try {
    if (hasPendingE2eeCreationForSlug(storage, accountId, workspaceSlug)) return false;
    const evidence = readWorkspaceModeEvidence(storage, accountId, workspaceId);
    if (evidence.encrypted || evidence.rejected) return false;
    const descriptor = readWorkspaceModeProof(storage, accountId, workspaceId, workspaceSlug);
    if (!descriptor) return false;
    return !('contentMode' in descriptor) || descriptor.contentMode === 'plaintext';
  } catch {
    return false;
  }
}

/** Holds the routed workspace until the runtime's admission verdict exists.
 * Ordinary workspaces receive a provisional verdict immediately and render as
 * before E2EE; only workspaces with encryption evidence wait here.
 */
export function WorkspaceAdmissionGate({
  workspaceName,
  children,
}: {
  workspaceName: string;
  children: ReactNode;
}) {
  const platform = usePlatform();
  const mode = useAtomValue(workspaceContentModeAtom);
  const currentWorkspaceId = useAtomValue(currentWorkspaceIdAtom);
  const user = useAtomValue(userAtom);
  const runtime = useAtomValue(runtimeAtom);
  const initializing = useAtomValue(runtimeInitializingAtom);
  const encrypted = Boolean(
    mode?.descriptor && 'contentMode' in mode.descriptor && mode.descriptor.contentMode === 'e2ee'
  );
  const failure = useAtomValue(workspaceRuntimeInitFailureAtom);
  const needsNativeIdentity =
    encrypted ||
    Boolean(failure?.workspaceSlug === workspaceName && failure.modeAdmission?.knownEncrypted);
  const e2eeAccountId = useE2eeAccountId(needsNativeIdentity);
  const accountId = user?.id ?? e2eeAccountId;
  const retryAdmission = useSetAtom(workspaceModeAdmissionRetryAtom);
  const encryptedCreationEnabled = useAtomValue(e2eeWorkspaceCreationFeatureEnabledAtom);
  const { t } = useTranslation();
  const navigate = useNavigate();
  const recoveryScope = JSON.stringify([accountId, workspaceName, failure]);
  const currentScope = useRef<string | null>(null);
  const [recheckScope, setRecheckScope] = useState<string | null>(null);
  const [showWaitBack, setShowWaitBack] = useState(false);
  const workspacesStore = platform.workspaces?.state;
  const workspacesState = useSyncExternalStore(
    workspacesStore ? workspacesStore.subscribe : noopSubscribe,
    workspacesStore ? workspacesStore.get : getUndefinedSnapshot,
    workspacesStore ? workspacesStore.get : getUndefinedSnapshot
  );
  const modeMissing = !mode || mode.workspaceSlug !== workspaceName || mode.accountId !== accountId;
  const runtimeReadyForEncrypted =
    encrypted &&
    runtime?.workspaceId === mode?.workspaceId &&
    runtime?.accountId === mode?.accountId &&
    runtime?.contentMode === 'e2ee';
  const currentlyEncrypted = encrypted || runtime?.contentMode === 'e2ee';
  const [wasAdmittedEncrypted, setWasAdmittedEncrypted] = useState(() => currentlyEncrypted);
  const leavingEncryptedWorkspace = currentlyEncrypted
    ? true
    : modeMissing
      ? wasAdmittedEncrypted
      : false;
  if (leavingEncryptedWorkspace !== wasAdmittedEncrypted) {
    setWasAdmittedEncrypted(leavingEncryptedWorkspace);
  }
  const verifiedLocalOrdinaryModeProof = useMemo(
    () =>
      hasVerifiedLocalOrdinaryModeProof({
        accountId,
        workspaceId: currentWorkspaceId,
        workspaceSlug: workspaceName,
        workspacesState,
      }),
    [accountId, currentWorkspaceId, workspaceName, workspacesState]
  );
  // Keep MainLayout/sidebar mounted across ordinary cloud workspace switches only
  // when verified local ordinary-mode proof matches currentWorkspaceIdAtom; never
  // carry children across an exit from an admitted E2EE workspace.
  const cachedOrdinaryMode =
    modeMissing &&
    !leavingEncryptedWorkspace &&
    failure?.workspaceSlug !== workspaceName &&
    verifiedLocalOrdinaryModeProof;
  const waitingForAdmission =
    Boolean(platform.e2eeWorkspaces) &&
    ((modeMissing && !cachedOrdinaryMode && failure?.workspaceSlug !== workspaceName) ||
      (!modeMissing && encrypted && !runtimeReadyForEncrypted && initializing));
  useEffect(() => {
    if (!waitingForAdmission) {
      setShowWaitBack(false);
      return undefined;
    }
    setShowWaitBack(false);
    const timer = setTimeout(() => setShowWaitBack(true), WAIT_BACK_DELAY_MS);
    return () => clearTimeout(timer);
  }, [waitingForAdmission, workspaceName]);
  useEffect(() => {
    currentScope.current = recoveryScope;
    return () => {
      if (currentScope.current === recoveryScope) currentScope.current = null;
    };
  }, [recoveryScope]);
  const backToWorkspaces = () => {
    const workspaces = platform.workspaces?.state.get();
    const others =
      workspaces?.status === 'ready'
        ? workspaces.workspaces.filter((item) => item.slug !== workspaceName)
        : [];
    const ordinarySlug = getPreferredOrdinaryWorkspaceSlug(
      workspaces?.status === 'ready'
        ? others.find((item) => item.id === workspaces.activeWorkspaceId)
        : null,
      others,
      readPreferredWorkspaceSlug()
    );
    const fallbackSlug =
      ordinarySlug ??
      others.find(
        (item): item is typeof item & { slug: string } =>
          typeof item.slug === 'string' && isNavigableWorkspaceSlug(item.slug)
      )?.slug;
    void navigate(
      fallbackSlug
        ? { to: '/$workspaceName/chat', params: { workspaceName: fallbackSlug } }
        : { to: '/workspace/create', search: { allowExisting: true } }
    );
  };
  if (
    failure?.workspaceSlug === workspaceName &&
    failure.errorType === 'e2ee_device_revoked' &&
    failure.workspaceId
  ) {
    const workspaceId = failure.workspaceId;
    // Membership remains: this device may be paired again from the control page.
    return (
      <RouteMessage
        gate={null}
        testId="workspace-device-revoked"
        title={t('e2ee.devices.revokedTitle')}
        description={t('e2ee.devices.revoked')}
        actionLabel={t('e2ee.devices.pairAgain')}
        onRetry={() =>
          void navigate({
            to: '/workspace/e2ee/$workspaceId',
            params: { workspaceId },
            search: { blocked: true },
          })
        }
      />
    );
  }
  if (failure?.workspaceSlug === workspaceName && failure.errorType === 'e2ee_member_removed')
    return (
      <RouteMessage
        gate={null}
        testId="workspace-access-removed"
        title={t('e2ee.members.removedTitle')}
        description={t('e2ee.members.removed')}
        actionLabel={t('e2ee.lostAccess.back')}
        onRetry={backToWorkspaces}
      />
    );
  if (
    failure?.workspaceSlug === workspaceName &&
    failure.errorType === E2eeWebAssemblyUnavailableError.name
  )
    return (
      <RouteMessage
        gate={null}
        testId="workspace-wasm-unavailable"
        title={t('e2ee.failure.wasmUnavailable.title')}
        description={t('e2ee.failure.wasmUnavailable.body')}
        actionLabel={t('e2ee.lostAccess.back')}
        onRetry={backToWorkspaces}
      />
    );
  if (
    failure?.workspaceSlug === workspaceName &&
    (failure.errorType === 'SecurityError' ||
      (isWebBrowserStorageRuntime() && safeStorage() === null))
  )
    return (
      <RouteMessage
        gate={null}
        testId="workspace-storage-blocked"
        title={t('e2ee.mode.storageBlockedTitle')}
        description={t('e2ee.mode.storageBlockedHelp')}
        actionLabel={t('e2ee.lostAccess.back')}
        onRetry={backToWorkspaces}
      />
    );
  if (failure?.workspaceSlug === workspaceName && failure.awaitingLogin)
    return (
      <RouteMessage
        gate={null}
        testId="workspace-offline-unavailable"
        title={t('e2ee.mode.offlineUnavailable')}
        description={t('e2ee.mode.offlineUnavailableHelp')}
        onRetry={() => retryAdmission((value) => value + 1)}
      />
    );
  if (!platform.e2eeWorkspaces) return children;
  if (!mode || mode.workspaceSlug !== workspaceName || mode.accountId !== accountId) {
    if (failure?.workspaceSlug !== workspaceName) {
      if (cachedOrdinaryMode) return children;
      return (
        <BlockingWaitPlaceholder
          gate="workspace_admission"
          variant="boot"
          title={t('workspace.route.loadingTitle')}
          description={t(
            encrypted || needsNativeIdentity
              ? 'e2ee.mode.verifyingAccess'
              : 'workspace.route.loadingDescription'
          )}
          action={
            showWaitBack ? (
              <div {...stylex.props(styles.waitBack)}>
                <Button
                  variant="ghost"
                  size="small"
                  data-testid="workspace-admission-wait-back"
                  onClick={backToWorkspaces}
                >
                  {t('e2ee.lostAccess.back')}
                </Button>
              </div>
            ) : undefined
          }
        />
      );
    }
    const encryption = showsEncryptionDetail(failure, encryptedCreationEnabled);
    return (
      <div {...stylex.props(styles.failureShell)}>
        <div {...stylex.props(styles.failureBack)}>
          <Button
            variant="secondary"
            size="small"
            data-testid="workspace-admission-back"
            onClick={backToWorkspaces}
          >
            {t('e2ee.lostAccess.back')}
          </Button>
        </div>
        <RouteMessage
          gate="workspace_admission"
          title={encryption ? t('e2ee.mode.failed') : t('workspace.route.openErrorTitle')}
          description={
            encryption
              ? t(
                  recheckScope === recoveryScope
                    ? 'e2ee.mode.identityRecheckHelp'
                    : admissionFailureHelp(failure.errorType)
                )
              : t('workspace.route.openErrorDescription')
          }
          onRetry={() => {
            const identityFailure =
              failure.errorType === E2eeLocalEvidenceCorruptError.name ||
              failure.errorType === E2eeLocalEvidenceConflictError.name;
            const workspaceId = failure.modeAdmission?.workspaceId;
            const native = platform.e2eeWorkspaces?.runtime;
            const isCurrent = () => currentScope.current === recoveryScope;
            void (async () => {
              try {
                if (identityFailure && accountId) {
                  const storage = safeStorage();
                  if (!storage) {
                    if (isCurrent()) setRecheckScope(recoveryScope);
                    return;
                  }
                  if (workspaceId)
                    await recoverE2eeWorkspaceIdentity({
                      storage,
                      accountId,
                      workspaceId,
                      runtime: native,
                      isCurrent,
                    });
                  else repairUnreadableE2eeCaches(storage, accountId);
                }
                if (isCurrent()) retryAdmission((value) => value + 1);
              } catch {
                if (isCurrent()) setRecheckScope(recoveryScope);
              }
            })();
          }}
        />
      </div>
    );
  }
  if (
    mode.descriptor &&
    'contentMode' in mode.descriptor &&
    mode.descriptor.contentMode === 'e2ee'
  ) {
    if (
      runtime?.workspaceId === mode.workspaceId &&
      runtime.accountId === mode.accountId &&
      runtime.contentMode === 'e2ee'
    )
      return children;
    if (initializing)
      return (
        <BlockingWaitPlaceholder
          gate="workspace_admission"
          variant="boot"
          title={t('workspace.route.loadingTitle')}
          description={t('e2ee.mode.verifyingAccess')}
          action={
            showWaitBack ? (
              <div {...stylex.props(styles.waitBack)}>
                <Button
                  variant="ghost"
                  size="small"
                  data-testid="workspace-admission-wait-back"
                  onClick={backToWorkspaces}
                >
                  {t('e2ee.lostAccess.back')}
                </Button>
              </div>
            ) : undefined
          }
        />
      );
    const storage = safeStorage();
    // This device created it but could not finish yet. No other device can approve it; the
    // create page lists the saved request with Continue.
    if (storage && mode.accountId && findSavedE2eeCreation(storage, mode.accountId, workspaceName))
      return <BootNavigate to="/workspace/create" search={{ allowExisting: true }} replace />;
    return (
      <BootNavigate
        to="/workspace/e2ee/$workspaceId"
        params={{ workspaceId: mode.workspaceId }}
        search={{ blocked: true }}
        replace
      />
    );
  }
  return children;
}
