import * as stylex from '@stylexjs/stylex';
import { clearSessionImageCache } from '../lib/session-image-cache';
import { releaseMachineFlockRuntimeCaches } from '../hooks/use-machine-flock-rows';
import { roostHistoryDatabase } from '../lib/roost-history-cache';
import { encryptedRoostReplicaDbName } from '../lib/roost-replica/db-names';
import { ClientPluginHostProvider } from '../plugins/client-host-provider';
import { subscribeAttachmentWorkspaceMode } from '@/lib/attachment-workspace-access';
import { subscribeE2eeLedgerChanges } from './e2ee-runtime-notifications';
import { getElectronIpcBridgeOverride, onIpcEvent } from '@/lib/electron-ipc-client';
import { desktopWindowId } from '@/lib/desktop-window';
import {
  e2eeAccessLoss,
  type E2eeAccessLoss,
  retainEncryptedWorkspaceCleanup,
  resumeEncryptedWorkspaceCleanup,
  retryRetiredEncryptedWorkspaceCleanup,
} from '@/lib/e2ee-member-removal';
import {
  encryptedLocalInstance,
  readEncryptedLocalIdentity,
  retainEncryptedLocalIdentity,
  type E2eeLocalDataIdentity,
  type E2eeLocalDataScope,
} from '@/lib/e2ee-local-data';
import {
  createWorkspaceRuntimeRetirements,
  type WorkspaceRuntimeResources,
} from './workspace-runtime-retirements';
import { createE2eeContent } from './desktop-e2ee-content';
import { getCanonicalWorkspaceTransportProvider } from './canonical-app-server-registry';
import { useE2eeAccountId } from '@/lib/e2ee-account';
import { SessionPendingSendsHost } from '../components/chat/session-pending-sends-host';
import { clearAllDevicePreviewCaches } from '../components/sessions/ios-simulator/device-preview-cache';
import { clearAllManagedPreviewFrames } from '../components/sessions/managed-preview-frame-cache';
import { clearAllSessionBrowserResumeStates } from '../components/sessions/session-browser-resume-state';
import {
  WorkspaceKeyReceptionNotice,
  type KeyReceptionWait,
} from '../components/workspace-key-reception-notice';
import { WorkspaceHostIdentityNotice } from '../components/workspace-host-identity-notice';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useRouter } from '@tanstack/react-router';
import { atom, useAtomValue, useSetAtom, useStore } from 'jotai';
import { Button } from '@lody/ui/button';
import { Card } from '@lody/ui/card';
import { Spinner } from '@lody/ui/spinner';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text as uiText } from '@lody/ui/tokens/scales.stylex';
import {
  getPreferredOrdinaryWorkspaceSlug,
  isNavigableWorkspaceSlug,
  readPreferredWorkspaceSlug,
} from '@/lib/workspace';
import { LODY_PRESENCE_HEARTBEAT_MS, type MachineId, type WorkspaceId } from '@lody/shared';
import {
  authTokenAtom,
  runtimeAtom,
  workspaceModeAdmissionRetryAtom,
  workspaceRuntimeInitFailureAtom,
} from '@/atoms/runtime';
import { setSessionRunConfigDraftAccountAtom } from '@/atoms/session-run-config-drafts';
import { updateChatLandingRunConfigDraftAtom } from '@/atoms/chat-landing-draft';
import { currentWorkspaceIdAtom, currentWorkspaceSlugAtom, userAtom } from '@/atoms';
import {
  clearDocMetaCacheAtom,
  docMetaSubscriptionAtom,
  waitForDocMetaCache,
} from '@/atoms/doc-meta';
import {
  clearLodyPresenceStatesAtom,
  setLodyPresenceNowMsAtom,
  setDuplicateMachineIdsAtom,
  setLodyPresenceStatesAtom,
  setLodyPresenceSyncStateAtom,
} from '@/atoms/presence';
import {
  localAgentEnabledAtom,
  localProbeAttemptedAtom,
  localProbeEffectAtom,
  localProbeResultAtom,
} from '@/atoms/local-probe';
import {
  lodyControlConnectionStateAtom,
  runtimeInitializingAtom,
  browserOnlineAtom,
} from '@/atoms/control-connection';
import { API_BASE_URL } from '@/lib';
import { getCachedWorkspaceId } from '@/lib/local-storage-cache';
import { recordClientError } from '@/lib/client-log';
import { usePostHog } from '@/lib/posthog-context';
import type { createWorkspaceRuntime } from './create-workspace-runtime';
import { reportWorkspaceCloseFailure } from './workspace-close-diagnostics';
import { resolveCloudPlatformRuntimePolicy } from './cloud-platform-runtime-policy';
import type { EagerSyncSurface } from './background-sync-coordinator';
import { resolveEffectiveWorkspaceId } from './resolve-effective-workspace-id';
import { getLocalWorkspaceSlug, useLocalWorkspace } from './local-platform-provider';
import { getAppWindowLocation } from '@/lib/app-location';
import { isTodayWindow, isWarmWindow } from '@/lib/desktop-window';
import { markTodayWindowBoot } from '@/lib/today/today-window-boot-timeline';
import { capturePostHogEvent } from '@/lib/posthog-analytics';
import { maybeClearLodyCacheOnBoot } from '@/lib/clear-local-cache';
import { describeErrorType } from '@/lib/workspace-data-scope';
import { isElectronRenderer } from '@/lib/electron';
import { isNativeAppShell } from '@/lib/native-platform';
import { isWebAssemblyCryptoAvailable } from '@lody/e2ee-core/protocol';
import { personalHostFailureCode } from '@/lib/e2ee-control-failure';
import { E2eeWebAssemblyUnavailableError } from './cloud-e2ee-workspaces';
import { usePlatform } from '@lody/platform/react';
import { useVisibleMachineMetas } from '@/hooks/use-visible-machine-metas';
import { subscribeLocalAuthStateCleared } from '@/lib/auth';
import { workspaceContentModeAtom } from '@/atoms/workspace-content-mode';
import type { WorkspaceAdmissionDescriptor } from '@lody/cloud-api';
import { isListedEncryptedWorkspace } from '@/components/e2ee/encrypted-workspace-mark';
import {
  E2eeLocalEvidenceCorruptError,
  E2eeLocalEvidenceConflictError,
  hasEncryptedEvidenceForAnyAccount,
  hasPendingE2eeCreationForSlug,
  isWorkspaceModeStorageKey,
  readWorkspaceModeEvidence,
  recordWorkspaceModeRejection,
  retainWorkspaceModeProof,
  type WorkspaceModeEvidence,
} from '@/lib/e2ee-workspace-storage';
import {
  assertNoRetainedEncryptedIdentity,
  describeAuthenticatedWorkspace,
  type HostIdentityStall,
  waitForWorkspaceContentAdmission,
  isWorkspaceModeRejection,
  WORKSPACE_MODE_ADMISSION_TIMEOUT_MS,
  WorkspaceModeAdmissionTimeoutError,
  WorkspaceModeMismatchError,
} from './workspace-mode-admission';
import { useWorkspaceModeProofPrefetch } from './workspace-mode-prefetch';

type SavedMode = {
  /** Local mode evidence for each candidate workspace ID of the current slug. */
  evidence: ReadonlyMap<string, WorkspaceModeEvidence>;
  /** An unresolved encrypted creation intent names this slug. */
  pendingCreation: boolean;
  error: unknown;
};
const FIRST_KEY_RECEPTION_RETRY_MS = [1_000, 1_500, 2_000, 3_000, 5_000, 8_000] as const;
const FIRST_KEY_RECEPTION_STEADY_MS = 10_000;
const styles = stylex.create({
  waitingPage: {
    display: 'flex',
    minHeight: '100dvh',
    width: '100%',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.background,
    padding: space[6],
    boxSizing: 'border-box',
  },
  waitingCard: {
    width: '100%',
    maxWidth: '28rem',
  },
  waitingBody: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
  },
  waitingHeader: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
  },
  waitingTitle: {
    margin: 0,
    fontSize: uiText.headlineSize,
    fontWeight: 600,
    color: colors.label,
  },
  waitingText: {
    margin: 0,
    fontSize: uiText.subheadlineSize,
    color: colors.secondaryLabel,
  },
  waitingError: {
    margin: 0,
    fontSize: uiText.footnoteSize,
    color: colors.destructive,
  },
  waitingActions: {
    display: 'flex',
    flexWrap: 'wrap',
    gap: space[2],
    paddingTop: space[1],
  },
});
type RuntimeKeyReceptionWait = KeyReceptionWait & {
  accountId: string | null;
  workspaceSlug: string;
  phase: 'open' | 'save';
};
const noSavedMode: SavedMode = { evidence: new Map(), pendingCreation: false, error: null };

type RuntimeDeps = Parameters<typeof createWorkspaceRuntime>[0];
type DetachedRuntimeCallbacks = Pick<
  RuntimeDeps,
  | 'waitForContentAdmission'
  | 'getWorkspaceRole'
  | 'getAuthorizedMachineIds'
  | 'readDocMetaCache'
  | 'onAnalyticsEvent'
  | 'onControlConnectionStateChange'
  | 'onPresenceSnapshot'
  | 'onDuplicateMachineIds'
  | 'onPresenceSyncStateChange'
>;

// Wraps callbacks passed into `createWorkspaceRuntime` at module scope so a
// disposed runtime can never retain an older `RuntimeProvider` render closure
// (and its previous `runtime`/`LoroRepo`) via shared V8 Context scopes.
function createDetachedRuntimeCallbacks(initial: DetachedRuntimeCallbacks) {
  let active: DetachedRuntimeCallbacks | null = initial;
  const callbacks: DetachedRuntimeCallbacks = {
    ...(initial.waitForContentAdmission
      ? {
          waitForContentAdmission: (signal) =>
            active?.waitForContentAdmission
              ? active.waitForContentAdmission(signal)
              : Promise.reject(new Error('Runtime disposed')),
        }
      : {}),
    getWorkspaceRole: () => active?.getWorkspaceRole?.() ?? null,
    getAuthorizedMachineIds: () => active?.getAuthorizedMachineIds?.() ?? null,
    readDocMetaCache: (repo, signal) =>
      active?.readDocMetaCache ? active.readDocMetaCache(repo, signal) : Promise.resolve(null),
    ...(initial.onAnalyticsEvent
      ? {
          onAnalyticsEvent: (event) => {
            active?.onAnalyticsEvent?.(event);
          },
        }
      : {}),
    onControlConnectionStateChange: (state) => {
      active?.onControlConnectionStateChange?.(state);
    },
    onPresenceSnapshot: (states) => {
      active?.onPresenceSnapshot?.(states);
    },
    onDuplicateMachineIds: (machineIds) => {
      active?.onDuplicateMachineIds?.(machineIds);
    },
    onPresenceSyncStateChange: (state) => {
      active?.onPresenceSyncStateChange?.(state);
    },
  };
  return {
    callbacks,
    release: () => {
      active = null;
    },
  };
}

const RUNTIME_ABORT_REASON = new DOMException('Workspace runtime aborted', 'AbortError');
const RUNTIME_DISPOSED_ERROR = new Error('Runtime disposed');

const isEncryptedDescriptor = (
  descriptor: WorkspaceAdmissionDescriptor
): descriptor is Extract<WorkspaceAdmissionDescriptor, { contentMode: 'e2ee' }> =>
  'contentMode' in descriptor && descriptor.contentMode === 'e2ee';

const isExpectedRuntimeShutdownError = (error: unknown): boolean => {
  if (!(error instanceof Error)) {
    return false;
  }
  return error.message === 'Destroyed' || error.message === 'Runtime disposed';
};

const logRuntimeOperationError = (operation: string, error: unknown): void => {
  if (
    error instanceof DOMException &&
    error.name === 'AbortError' &&
    error.message === 'Authentication superseded'
  ) {
    console.debug(`RuntimeProvider: ${operation} cancelled by newer authentication`);
    return;
  }
  if (isExpectedRuntimeShutdownError(error)) {
    console.info(`RuntimeProvider: ${operation} skipped during shutdown`);
    return;
  }
  console.error(`RuntimeProvider: ${operation} failed`, error);
  recordClientError('runtime.operation_failed', error, { operation });
};

const resolveRuntimeEagerSyncSurface = (): EagerSyncSurface => {
  if (isElectronRenderer()) {
    return 'desktop';
  }
  if (isNativeAppShell()) {
    return 'mobile';
  }
  return 'web';
};

const deferredDocMetaSubscriptionAtom = atom(undefined);

export function RuntimeProvider({ children }: { children: ReactNode }) {
  const router = useRouter({ warn: false });
  const startup = router?.options?.context?.startupAssets;
  const platform = usePlatform();
  const [keyUpdateWorkspace, setKeyUpdateWorkspace] = useState<string | null>(null);
  const [keyReceptionWait, setKeyReceptionWait] = useState<RuntimeKeyReceptionWait | null>(null);
  // Non-terminal: the workspace stays open and unclassified while the host is re-asked.
  const [hostIdentityWait, setHostIdentityWait] = useState<
    (Omit<HostIdentityStall, 'error'> & { workspaceId: string }) | null
  >(null);
  const retryKeyUpdateRef = useRef<() => Promise<void>>(async () => {});
  // Use workspaceSlug for runtime initialization (available immediately from URL)
  // Use workspaceId for WebSocket connections (requires server response)
  const routeWorkspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const workspaceId = useAtomValue(currentWorkspaceIdAtom);
  const localProbeResult = useAtomValue(localProbeResultAtom);
  const localProbeAttempted = useAtomValue(localProbeAttemptedAtom);
  const localAgentEnabled = useAtomValue(localAgentEnabledAtom);
  const token = useAtomValue(authTokenAtom);
  const currentUser = useAtomValue(userAtom);
  const retirements = useRef(createWorkspaceRuntimeRetirements());
  const runtime = useAtomValue(runtimeAtom);
  const [pluginAdmission, setPluginAdmission] = useState<{
    runtime: NonNullable<typeof runtime>;
    workspaceId: string;
    workspaceSlug: string;
    accountId: string | null;
    storageNamespace: string;
    genesis?: string;
    signal: AbortSignal;
  } | null>(null);
  const setRuntime = useSetAtom(runtimeAtom);
  const setRuntimeInitFailure = useSetAtom(workspaceRuntimeInitFailureAtom);
  const runtimeInitFailure = useAtomValue(workspaceRuntimeInitFailureAtom);
  const admissionRetry = useAtomValue(workspaceModeAdmissionRetryAtom);
  const retryAdmission = useSetAtom(workspaceModeAdmissionRetryAtom);
  const setContentMode = useSetAtom(workspaceContentModeAtom);
  const store = useStore();
  const setControlConnectionState = useSetAtom(lodyControlConnectionStateAtom);
  const setRuntimeInitializing = useSetAtom(runtimeInitializingAtom);
  const setBrowserOnline = useSetAtom(browserOnlineAtom);
  const isLocalPlatform = platform.sync.mode === 'local';
  const todayPath = isLocalPlatform && isTodayWindow() ? getAppWindowLocation().pathname : null;
  const deferDocMeta = todayPath === '/' || todayPath?.endsWith('/today-window');
  useAtomValue(deferDocMeta ? deferredDocMetaSubscriptionAtom : docMetaSubscriptionAtom);
  useAtomValue(localProbeEffectAtom);
  const clearDocMetaCache = useSetAtom(clearDocMetaCacheAtom);
  const clearPresenceStates = useSetAtom(clearLodyPresenceStatesAtom);
  const setPresenceStates = useSetAtom(setLodyPresenceStatesAtom);
  const setDuplicateMachineIds = useSetAtom(setDuplicateMachineIdsAtom);
  const setPresenceNowMs = useSetAtom(setLodyPresenceNowMsAtom);
  const setPresenceSyncState = useSetAtom(setLodyPresenceSyncStateAtom);
  const visibleMachineIndex = useVisibleMachineMetas({
    includeMachineFlock: false,
    syncMachineFlock: false,
  });
  const authorizedMachineIdsRef = useRef<{
    machineIds: ReadonlySet<MachineId>;
    workspaceId: WorkspaceId;
  } | null>(null);
  authorizedMachineIdsRef.current =
    visibleMachineIndex.isLoading || !workspaceId
      ? null
      : {
          workspaceId,
          machineIds: new Set(visibleMachineIndex.convexAuthorizedMachineIds),
        };

  // Routed to PostHog via the runtime's onAnalyticsEvent. Kept in a ref so the
  // (slug/id-keyed) init effect does not re-run when the PostHog client identity changes.
  const postHog = usePostHog();
  const postHogRef = useRef(postHog);
  postHogRef.current = postHog;
  const tokenRef = useRef(token);
  tokenRef.current = token;

  const prevWorkspaceSlugRef = useRef<string | null>(null);
  const prevWorkspaceIdRef = useRef<WorkspaceId | null>(null);

  // Local (open-source) platform: the effective workspace id is the CLI's
  // implicit workspace — no cached/server id arbitration, no auth involved.
  const offlineEncryptedCandidate =
    !isLocalPlatform &&
    Boolean(platform.e2eeWorkspaces) &&
    (() => {
      try {
        const ids = [
          workspaceId,
          routeWorkspaceSlug ? getCachedWorkspaceId(routeWorkspaceSlug) : null,
        ];
        return ids.some((id) => Boolean(id && hasEncryptedEvidenceForAnyAccount(localStorage, id)));
      } catch {
        return false;
      }
    })();
  const offlineE2eeAccountId = useE2eeAccountId(offlineEncryptedCandidate);
  const accountId =
    currentUser?.id ??
    (isLocalPlatform ? 'local' : offlineEncryptedCandidate ? offlineE2eeAccountId : null);
  const draftAccountId = currentUser?.id ?? null;
  const setRunConfigDraftAccount = useSetAtom(setSessionRunConfigDraftAccountAtom);
  const updateChatLandingRunConfigDraft = useSetAtom(updateChatLandingRunConfigDraftAtom);
  useEffect(() => {
    // An absent auth snapshot can be hydration. Only confirmed logout below
    // ends ownership; a positive identity also handles direct account changes.
    if (draftAccountId) setRunConfigDraftAccount(draftAccountId);
  }, [draftAccountId, setRunConfigDraftAccount]);
  useEffect(() => {
    // A fresh authenticated token can establish a new login for the same user
    // even when the cached user id never changed. Merely clearing the owner
    // must not re-arm it from the unchanged, pre-logout identity/token.
    if (token && draftAccountId) setRunConfigDraftAccount(draftAccountId);
  }, [token, draftAccountId, setRunConfigDraftAccount]);
  useEffect(() => {
    const unsubscribe = subscribeLocalAuthStateCleared(() => {
      setRunConfigDraftAccount(null);
      updateChatLandingRunConfigDraft({ type: 'clear-all' });
      clearAllManagedPreviewFrames();
      clearAllSessionBrowserResumeStates();
      clearAllDevicePreviewCaches();
    });
    return () => {
      unsubscribe();
      setRunConfigDraftAccount(null);
      updateChatLandingRunConfigDraft({ type: 'clear-all' });
    };
    // This is the app owner, not the workspace runtime. Route/workspace changes
    // and transport restarts must preserve unsent drafts.
  }, [setRunConfigDraftAccount, updateChatLandingRunConfigDraft]);
  const telemetryEnabled = platform.capabilities.has('telemetry');
  const localWorkspace = useLocalWorkspace(routeWorkspaceSlug);
  // Start the local Repo and metadata sync while the spare still has no route.
  // A matching claim keeps these effect keys unchanged and retains the runtime.
  const workspaceSlug =
    routeWorkspaceSlug ??
    (isLocalPlatform && isWarmWindow() && localWorkspace
      ? getLocalWorkspaceSlug(localWorkspace)
      : null);
  const { ready: localAgentRuntimeReady } = resolveCloudPlatformRuntimePolicy({
    electron: isElectronRenderer(),
    localAgentEnabled,
  });

  // Compute effective workspaceId:
  // - Prefer cached id for the current slug (offline-first, avoids stale auth ids during transitions)
  // - Otherwise, use server/auth id only if it is not stale.
  // This is computed outside effect so it's stable across renders.
  const cachedId = workspaceSlug
    ? (getCachedWorkspaceId(workspaceSlug) as WorkspaceId | null)
    : null;
  const [modeStorageRevision, setModeStorageRevision] = useState(0);
  // Rejections whose durable marker storage refused; they hold for this session.
  const sessionModeRejectionsRef = useRef(new Set<string>());
  const modeCloud = Boolean(platform.e2eeWorkspaces) && !isLocalPlatform;
  // Both candidate IDs are checked so neither a stale cache nor a stale server
  // id can hide this workspace's encrypted evidence. Equal IDs keep one key, so
  // the server confirming the cached ID does not invalidate the read.
  const modeCandidateKey = [...new Set([cachedId, workspaceId].filter(Boolean))].join('\n');
  useEffect(() => {
    if (!modeCloud || !modeCandidateKey) return undefined;
    const ids = modeCandidateKey.split('\n');
    const changed = (event: StorageEvent) => {
      if (
        event.storageArea === localStorage &&
        (event.key === null || event.oldValue !== event.newValue) &&
        (accountId
          ? ids.some((id) => isWorkspaceModeStorageKey(event.key, accountId, id))
          : event.key === null || event.key.startsWith('lody-e2ee-'))
      )
        setModeStorageRevision((value) => value + 1);
    };
    window.addEventListener('storage', changed);
    const stopAttachmentMode = subscribeAttachmentWorkspaceMode((owner, id) => {
      if (owner === accountId && ids.includes(id)) setModeStorageRevision((value) => value + 1);
    });
    return () => {
      window.removeEventListener('storage', changed);
      stopAttachmentMode();
    };
  }, [modeCloud, accountId, modeCandidateKey]);
  const savedMode = useMemo((): SavedMode => {
    // Relevant storage events, and an explicit retry after local repair, invalidate this read.
    void modeStorageRevision;
    void admissionRetry;
    if (!modeCloud || !workspaceSlug) return noSavedMode;
    try {
      const evidence = new Map<string, WorkspaceModeEvidence>();
      for (const id of modeCandidateKey ? modeCandidateKey.split('\n') : []) {
        evidence.set(
          id,
          accountId
            ? (() => {
                const read = readWorkspaceModeEvidence(localStorage, accountId, id);
                return sessionModeRejectionsRef.current.has(JSON.stringify([accountId, id]))
                  ? { ...read, rejected: true }
                  : read;
              })()
            : {
                descriptor: null,
                encrypted: hasEncryptedEvidenceForAnyAccount(localStorage, id),
                rejected: false,
              }
        );
      }
      return {
        evidence,
        pendingCreation: accountId
          ? hasPendingE2eeCreationForSlug(localStorage, accountId, workspaceSlug)
          : false,
        error: null,
      };
    } catch (error) {
      return { evidence: new Map(), pendingCreation: false, error };
    }
  }, [modeCloud, accountId, workspaceSlug, modeCandidateKey, modeStorageRevision, admissionRetry]);
  // The listing's mode is display metadata: it can only demand authoritative
  // admission, never prove plaintext.
  const workspacesStore = platform.workspaces.state;
  const listedEncrypted = useSyncExternalStore(workspacesStore.subscribe, () => {
    if (!modeCloud || !workspaceSlug) return false;
    const state = workspacesStore.get();
    return (
      state.status === 'ready' &&
      state.workspaces.some(
        (item) =>
          (item.slug === workspaceSlug || modeCandidateKey.split('\n').includes(item.id)) &&
          isListedEncryptedWorkspace(item)
      )
    );
  });
  const localEncryptedEvidence =
    savedMode.pendingCreation || [...savedMode.evidence.values()].some((item) => item.encrypted);
  // A recorded non-plaintext answer demands admission without proving encryption,
  // so failure wording stays generic unless encrypted creation is on.
  const localRejection = [...savedMode.evidence.values()].some((item) => item.rejected);
  // Owner-approved availability trade-off: a workspace without local encrypted
  // evidence and not listed as encrypted opens through the pre-E2EE offline-first
  // path; its mode is verified in the background, which retires the runtime if
  // the workspace turns out to be encrypted. Workspaces with evidence keep
  // authoritative admission before any data plane.
  const requiresAdmission =
    modeCloud &&
    (localEncryptedEvidence || localRejection || listedEncrypted || savedMode.error !== null);
  const knownEncrypted = localEncryptedEvidence || listedEncrypted;
  const effectiveWorkspaceId = isLocalPlatform
    ? workspaceSlug
      ? ((localWorkspace?.id as WorkspaceId | undefined) ?? null)
      : null
    : requiresAdmission
      ? (workspaceId ??
        (cachedId && savedMode.evidence.get(cachedId)?.descriptor ? cachedId : null))
      : resolveEffectiveWorkspaceId({
          workspaceSlug,
          cachedWorkspaceId: cachedId,
          serverWorkspaceId: workspaceId,
          prevWorkspaceSlug: prevWorkspaceSlugRef.current,
          prevServerWorkspaceId: prevWorkspaceIdRef.current,
        });
  // Read inside the initialization effect without making a newly cached proof,
  // or the same proof re-read, restart a healthy runtime. Changes that matter
  // (new encrypted evidence, unreadable evidence, retry) change effect keys.
  const savedModeRef = useRef(savedMode);
  savedModeRef.current = savedMode;
  // Recovery lookup only; native independently verifies this cached/listed ID.
  const recoveryWorkspaceIdRef = useRef(workspaceId ?? cachedId);
  recoveryWorkspaceIdRef.current = workspaceId ?? cachedId;
  const knownEncryptedRef = useRef(knownEncrypted);
  knownEncryptedRef.current = knownEncrypted;
  const savedModeErrorType = savedMode.error ? describeErrorType(savedMode.error) : null;
  // An encrypted workspace always syncs through the cloud, so the Run local agent
  // setting (`cloud` <-> `dual`) never changes its runtime: keying the effect on the
  // platform mode would tear down and reopen its native reader for nothing while the
  // local agent starts. A verified plaintext descriptor wins over encrypted listing
  // hints, and ordinary workspaces keep following the setting.
  const verifiedDescriptor = effectiveWorkspaceId
    ? savedMode.evidence.get(effectiveWorkspaceId)?.descriptor
    : undefined;
  const runtimeSyncMode =
    modeCloud &&
    knownEncrypted &&
    !(verifiedDescriptor && !isEncryptedDescriptor(verifiedDescriptor))
      ? 'cloud'
      : platform.sync.mode;
  // Only a dual runtime waits for the first setting snapshot; its arrival must not
  // restart a cloud-only (or encrypted) runtime that never waited for it.
  const runtimeSettingReady = runtimeSyncMode !== 'dual' || localAgentRuntimeReady;
  useWorkspaceModeProofPrefetch(platform, modeCloud ? accountId : null, workspaceSlug);
  const effectiveWorkspaceIdSource = isLocalPlatform
    ? effectiveWorkspaceId
      ? 'local-platform'
      : 'pending'
    : effectiveWorkspaceId && cachedId === effectiveWorkspaceId
      ? 'cache'
      : effectiveWorkspaceId && workspaceId === effectiveWorkspaceId
        ? 'server'
        : effectiveWorkspaceId
          ? 'previous'
          : 'pending';

  // A timed-out first admission should recover when connectivity or the same
  // account returns. Subscribe only while failed; auth refresh never owns a
  // healthy runtime or changes the initialization effect's keys.
  useEffect(() => {
    if (
      !platform.e2eeWorkspaces ||
      !accountId ||
      !workspaceSlug ||
      runtimeInitFailure?.workspaceSlug !== workspaceSlug ||
      (runtimeInitFailure.errorType !== WorkspaceModeAdmissionTimeoutError.name &&
        !runtimeInitFailure.awaitingLogin)
    )
      return undefined;
    let previousStatus = runtimeInitFailure.awaitingLogin
      ? 'loading'
      : platform.identity.session.get().status;
    const onSession = () => {
      const current = platform.identity.session.get();
      if (
        previousStatus !== 'authenticated' &&
        current.status === 'authenticated' &&
        current.user.id === accountId
      )
        retryAdmission((value) => value + 1);
      previousStatus = current.status;
    };
    const unsubscribe = platform.identity.session.subscribe(onSession);
    if (runtimeInitFailure.awaitingLogin) onSession();
    const onOnline = () => retryAdmission((value) => value + 1);
    window.addEventListener('online', onOnline);
    return () => {
      unsubscribe();
      window.removeEventListener('online', onOnline);
    };
  }, [
    platform.e2eeWorkspaces,
    platform.identity.session,
    accountId,
    workspaceSlug,
    runtimeInitFailure,
    retryAdmission,
  ]);
  const workspaceIdResolutionLogRef = useRef({
    cachedWorkspaceId: cachedId,
    serverWorkspaceId: workspaceId,
    workspaceIdSource: effectiveWorkspaceIdSource,
  });
  workspaceIdResolutionLogRef.current = {
    cachedWorkspaceId: cachedId,
    serverWorkspaceId: workspaceId,
    workspaceIdSource: effectiveWorkspaceIdSource,
  };

  useEffect(() => {
    prevWorkspaceSlugRef.current = workspaceSlug;
    prevWorkspaceIdRef.current = workspaceId;
  }, [workspaceId, workspaceSlug]);

  useEffect(() => {
    console.info('RuntimeProvider: workspace id resolution', {
      workspaceSlug,
      cachedWorkspaceId: cachedId,
      serverWorkspaceId: workspaceId,
      effectiveWorkspaceId,
      source: effectiveWorkspaceIdSource,
    });
  }, [cachedId, effectiveWorkspaceId, effectiveWorkspaceIdSource, workspaceId, workspaceSlug]);

  useEffect(() => {
    if (!workspaceSlug || typeof window === 'undefined') {
      return undefined;
    }
    const id = window.setInterval(() => {
      setPresenceNowMs();
    }, LODY_PRESENCE_HEARTBEAT_MS);
    return () => {
      window.clearInterval(id);
    };
  }, [setPresenceNowMs, workspaceSlug]);

  // Initialize runtime when we have a workspaceId (either from cache or server).
  // - If cached id exists for this slug: initialize immediately (offline-first)
  // - Otherwise: wait for server to respond with workspaceId
  useEffect(() => {
    // A failure describes one attempt; every new attempt starts without one.
    setRuntimeInitFailure(null);
    const saved = savedModeRef.current;
    const storedDescriptor = effectiveWorkspaceId
      ? (saved.evidence.get(effectiveWorkspaceId)?.descriptor ?? null)
      : null;
    const modeAdmissionFailure = (error: unknown) => ({
      workspaceSlug: workspaceSlug!,
      errorType: describeErrorType(error),
      modeAdmission: {
        knownEncrypted:
          knownEncryptedRef.current ||
          (error instanceof E2eeLocalEvidenceCorruptError &&
            ['Invalid genesis pin', 'Invalid encrypted evidence'].includes(error.message)) ||
          (error instanceof E2eeLocalEvidenceConflictError &&
            error.message === 'Workspace mode conflicts with encrypted evidence'),
        ...((effectiveWorkspaceId ?? recoveryWorkspaceIdRef.current)
          ? { workspaceId: (effectiveWorkspaceId ?? recoveryWorkspaceIdRef.current)! }
          : {}),
      },
    });
    // A restart of the same account/workspace (local-agent toggle, retry) keeps
    // the last verified mode so the workspace tree does not unmount and flash.
    // Anything that may change the verdict starts without one.
    const previousMode = store.get(workspaceContentModeAtom);
    const retainedMode =
      modeCloud &&
      workspaceSlug &&
      !saved.error &&
      previousMode?.descriptor &&
      previousMode.accountId === accountId &&
      previousMode.workspaceSlug === workspaceSlug &&
      previousMode.workspaceId === effectiveWorkspaceId &&
      (requiresAdmission
        ? JSON.stringify(previousMode.descriptor) === JSON.stringify(storedDescriptor)
        : !isEncryptedDescriptor(previousMode.descriptor))
        ? previousMode
        : null;
    if (!retainedMode) {
      setContentMode(
        modeCloud && workspaceSlug && !requiresAdmission
          ? storedDescriptor && effectiveWorkspaceId
            ? {
                accountId,
                workspaceSlug,
                workspaceId: effectiveWorkspaceId,
                descriptor: storedDescriptor,
              }
            : { accountId, workspaceSlug, workspaceId: effectiveWorkspaceId, descriptor: null }
          : null
      );
    }
    if (!workspaceSlug) {
      console.info('RuntimeProvider: clear runtime due to missing workspaceSlug');
      setRuntime(null);
      setControlConnectionState('idle');
      setRuntimeInitializing(false);
      clearDocMetaCache();
      clearPresenceStates();
      return undefined;
    }

    // Enter a new initialization cycle for this workspace.
    setRuntimeInitializing(true);
    if (saved.error) {
      setRuntime(null);
      setRuntimeInitFailure(modeAdmissionFailure(saved.error));
      setControlConnectionState('error');
      setRuntimeInitializing(false);
      return undefined;
    }
    const admissionTimeout = () => {
      const timeout = window.setTimeout(() => {
        setRuntimeInitFailure(modeAdmissionFailure(new WorkspaceModeAdmissionTimeoutError()));
        setRuntimeInitializing(false);
      }, WORKSPACE_MODE_ADMISSION_TIMEOUT_MS);
      return () => window.clearTimeout(timeout);
    };
    if (requiresAdmission && !accountId) return admissionTimeout();

    // The Electron main-process setting decides whether cloud desktop uses a
    // dual local-first runtime or a cloud-only control runtime. Wait for that
    // first snapshot so a persisted opt-out never opens the local socket even
    // briefly and never flashes a false reconnecting state.
    if (!runtimeSettingReady) {
      setControlConnectionState('idle');
      return undefined;
    }

    // Need workspaceId to initialize (either from cache or server)
    // Keep runtimeInitializing=true while waiting for workspaceId
    if (!effectiveWorkspaceId) {
      const { cachedWorkspaceId, serverWorkspaceId } = workspaceIdResolutionLogRef.current;
      console.info('RuntimeProvider: waiting for workspace id before runtime initialization', {
        workspaceSlug,
        cachedWorkspaceId,
        serverWorkspaceId,
      });
      return requiresAdmission ? admissionTimeout() : undefined;
    }

    setKeyUpdateWorkspace(null);
    setKeyReceptionWait(null);
    setHostIdentityWait(null);
    const waitForKey = (phase: RuntimeKeyReceptionWait['phase']) =>
      setKeyReceptionWait((previous) =>
        previous?.workspaceId === effectiveWorkspaceId && previous.phase === phase
          ? previous
          : { workspaceId: effectiveWorkspaceId, accountId, workspaceSlug, phase }
      );
    let disposed = false;
    // Set when background verification closes a provisionally opened runtime.
    let retired = false;
    let removed = false;
    let removalScope: E2eeLocalDataScope | null = null;
    let localIdentity: E2eeLocalDataIdentity | undefined;
    const handleMemberRemoval = (reason: E2eeAccessLoss) => {
      if (disposed || retired) return;
      removed = true;
      clearSessionImageCache();
      try {
        if (removalScope) retainEncryptedWorkspaceCleanup(removalScope);
      } catch (error) {
        logRuntimeOperationError('retain removal cleanup', error);
      }
      retire();
      // Device revocation keeps membership: the gate offers re-pairing for this workspace.
      setRuntimeInitFailure({
        workspaceSlug,
        errorType: reason,
        workspaceId: effectiveWorkspaceId,
      });
    };

    const initializationAbort = new AbortController();
    const newAdmission = () => {
      const admission = Promise.withResolvers<void>();
      // Background classification can fail before an outbound consumer exists.
      void admission.promise.catch(() => {});
      return admission;
    };
    let plaintextAdmission = newAdmission();
    let admissionFailed = false;
    let verifiedOrdinary = false;
    let modeVerification: Promise<void> | null = null;
    if (!isLocalPlatform && !modeCloud)
      plaintextAdmission.reject(new Error('e2ee_workspace_mode_unavailable'));
    const waitForContentAdmission = async (signal: AbortSignal) => {
      const owned = AbortSignal.any([signal, initializationAbort.signal]);
      const assertOwner = () => {
        owned.throwIfAborted();
        const session = platform.identity.session.get();
        if (
          disposed ||
          retired ||
          session.status === 'unauthenticated' ||
          (session.status === 'authenticated' && session.user.id !== accountId)
        )
          throw new Error('e2ee_account_changed');
      };
      const readProof = () => {
        if (!modeCloud || !accountId) return null;
        const evidence = readWorkspaceModeEvidence(localStorage, accountId, effectiveWorkspaceId);
        if (evidence.encrypted || evidence.rejected) {
          retire();
          setModeStorageRevision((value) => value + 1);
          throw new WorkspaceModeMismatchError();
        }
        return evidence.descriptor;
      };
      assertOwner();
      const proof = readProof();
      if (proof && !verifiedOrdinary) admit(proof);
      // Each failed attempt reports to its current waiters. It is not a mode
      // verdict: a later send may verify again or adopt SEC1's matching proof.
      if (admissionFailed) void verifyInBackground();
      await waitForWorkspaceContentAdmission(plaintextAdmission.promise, owned);
      assertOwner();
      readProof();
    };
    let workspaceRuntime: Awaited<ReturnType<typeof createWorkspaceRuntime>> | null = null;
    let pluginLease: AbortController | undefined;
    const publishPluginAdmission = () => {
      if (
        !workspaceRuntime ||
        pluginLease ||
        initializationAbort.signal.aborted ||
        !(
          isLocalPlatform ||
          verifiedOrdinary ||
          (encryptedAccess && localIdentity && nativeHasUsableKey)
        )
      )
        return;
      const identity = platform.identity.session.get();
      if (
        !isLocalPlatform &&
        (identity.status === 'unauthenticated' ||
          (identity.status === 'authenticated' && identity.user.id !== accountId))
      )
        return;
      pluginLease = new AbortController();
      const signal = AbortSignal.any([pluginLease.signal, initializationAbort.signal]);
      setPluginAdmission({
        runtime: workspaceRuntime,
        workspaceId: effectiveWorkspaceId,
        workspaceSlug,
        accountId,
        storageNamespace: localIdentity
          ? encryptedLocalInstance(localIdentity)
          : JSON.stringify([accountId, effectiveWorkspaceId]),
        genesis: localIdentity?.genesisHash,
        signal,
      });
    };
    // A logout and new login can be batched into one React render. Fence the old
    // installation at the identity notification, not merely on the next commit.
    const stopPluginIdentity = isLocalPlatform
      ? () => {}
      : platform.identity.session.subscribe(() => {
          const identity = platform.identity.session.get();
          if (
            identity.status === 'unauthenticated' ||
            (identity.status === 'authenticated' && identity.user.id !== accountId)
          ) {
            pluginLease?.abort();
            pluginLease = undefined;
            setPluginAdmission(null);
          } else if (identity.status === 'authenticated') publishPluginAdmission();
        });
    initializationAbort.signal.addEventListener('abort', stopPluginIdentity, { once: true });
    let disposal: Promise<void> | null = null;
    let contentDisposal: Promise<void> | undefined;
    let contentClosed = false,
      workspaceClosed = false;
    const reportedCloseFailures = new Set<string>();
    const retirementOwners = retirements.current;
    let nativeResource: WorkspaceRuntimeResources['native'];
    let repoResource: WorkspaceRuntimeResources['repo'];
    const encryptedRuntime = platform.e2eeWorkspaces?.runtime;
    let nativeLease: string | null = null;
    let nativeReaderOwner: string | undefined;
    let nativeLeasePreallocated = false;
    let nativeHasUsableKey = false;
    let nativeRefresh: Promise<void> | null = null;
    let nativeRefreshAgain = false;
    let firstKeyWaiting = false;
    let firstKeySessionEnded = false;
    let nativeAccessLossReported = false;
    let firstKeyPollTimer: ReturnType<typeof setTimeout> | undefined;
    let firstKeyPollAttempts = 0;
    let unsubscribeFirstKeySession: (() => void) | undefined;
    const clearFirstKeyPoll = () => {
      clearTimeout(firstKeyPollTimer);
      firstKeyPollTimer = undefined;
    };
    const stopFirstKeyReception = () => {
      clearFirstKeyPoll();
      unsubscribeFirstKeySession?.();
      unsubscribeFirstKeySession = undefined;
      if (firstKeyWaiting) {
        firstKeyWaiting = false;
        setKeyReceptionWait(null);
      }
    };
    const scheduleFirstKeyPoll = () => {
      if (
        disposed ||
        retired ||
        !firstKeyWaiting ||
        nativeHasUsableKey ||
        firstKeySessionEnded ||
        nativeAccessLossReported ||
        nativeRefresh ||
        firstKeyPollTimer !== undefined
      )
        return;
      const delay =
        FIRST_KEY_RECEPTION_RETRY_MS[firstKeyPollAttempts] ?? FIRST_KEY_RECEPTION_STEADY_MS;
      firstKeyPollTimer = setTimeout(() => {
        firstKeyPollTimer = undefined;
        // A manual check or ledger hint may have started a check in the meantime.
        // Its completion schedules the next timer without spending an attempt.
        if (nativeRefresh) return;
        firstKeyPollAttempts++;
        refreshNative();
      }, delay);
    };
    let nativeLedgerStatus: import('@lody/platform').E2eeRuntimeStatus | undefined;
    let unsubscribeNativeLedger: (() => void) | undefined;
    let unsubscribeNativeSession: (() => void) | undefined;
    let nativeRefreshOwed = false;
    const subscribeNativeLedger = () => {
      if (unsubscribeNativeLedger || !platform.e2eeWorkspaces?.subscribeLedgerHead) return;
      try {
        unsubscribeNativeLedger = platform.e2eeWorkspaces.subscribeLedgerHead(
          { workspaceId: effectiveWorkspaceId },
          (head) => {
            const local = nativeLedgerStatus;
            if (
              disposed ||
              retired ||
              !nativeLease ||
              !local ||
              head.workspaceId !== effectiveWorkspaceId ||
              head.genesisHash !== local.genesisHash
            )
              return;
            if (
              head.checkpoint.length > local.length ||
              (head.checkpoint.length === local.length &&
                head.checkpoint.headHash !== local.headHash)
            )
              refreshNative();
          },
          () => {}
        );
      } catch {
        // Hints are optional; ordinary refresh remains available.
      }
    };
    const resumeNativeNetwork = () => {
      const session = platform.identity.session.get();
      if (
        disposed ||
        retired ||
        !nativeLease ||
        session.status !== 'authenticated' ||
        session.user.id !== accountId
      )
        return;
      subscribeNativeLedger();
      if (nativeRefreshOwed) refreshNative();
    };
    const matchesNativeIdentity = (status: import('@lody/platform').E2eeRuntimeStatus) => {
      if (
        localIdentity &&
        (status.genesisHash !== localIdentity.genesisHash ||
          status.signingPublicKey !== localIdentity.signingPublicKey)
      ) {
        retire();
        retryAdmission((value) => value + 1);
        return false;
      }
      return true;
    };
    const acceptStatus = async (status: import('@lody/platform').E2eeRuntimeStatus) => {
      const native = encryptedRuntime;
      if (!native || !nativeLease || disposed || retired || firstKeySessionEnded) return;
      const leased = nativeLease;
      if (!matchesNativeIdentity(status)) return;
      nativeLedgerStatus = status;

      encryptedAccess?.updateStatus(status);
      if (encryptedAccess && workspaceRuntime && encryptedAccess.needsUpdate()) {
        await encryptedAccess.transition({
          // Explicit reception: omitted options skip the key round on a portable host.
          install: () =>
            status.hasCurrentKey
              ? native.status(leased)
              : native.refresh(leased, { keyMode: 'receive' }),
        });
        if (disposed || retired) return;
        if (encryptedAccess.phase() === 'ready') setKeyUpdateWorkspace(null);
      }
      if (
        firstKeyWaiting &&
        !nativeHasUsableKey &&
        !nativeAccessLossReported &&
        (status.hasCurrentKey || status.writeEpoch != null)
      ) {
        nativeHasUsableKey = true;
        stopFirstKeyReception();
        retryAdmission((value) => value + 1);
      }
    };
    const runNativeRefresh = (reportFailure = false): Promise<void> => {
      if (disposed || retired || firstKeySessionEnded || !nativeLease) return Promise.resolve();
      if (nativeRefresh) {
        if (reportFailure) return nativeRefresh.then(() => runNativeRefresh(true));
        nativeRefreshAgain = true;
        return Promise.resolve();
      }
      const native = encryptedRuntime;
      if (!native) return Promise.resolve();
      const leased = nativeLease;
      let refreshError: unknown = null;
      nativeRefreshOwed = false;
      const pending = native
        .refresh(leased, {
          keyMode: !nativeHasUsableKey && workspaceRuntime === null ? 'full' : 'none',
        })
        .then(acceptStatus)
        .catch(async (error: unknown) => {
          if (disposed || retired || firstKeySessionEnded) return;
          const lost = e2eeAccessLoss(error);
          if (lost) {
            handleMemberRemoval(lost);
            return;
          }
          refreshError = error;
          nativeRefreshOwed = true;
          // Reception failure stays retryable. Local edits remain intact; new
          // seals still require the verified current epoch key.
          try {
            const status = await native.status(leased);
            if (!disposed && !retired && matchesNativeIdentity(status))
              encryptedAccess?.updateStatus(status);
          } catch (statusError) {
            const statusLoss = e2eeAccessLoss(statusError);
            if (statusLoss) handleMemberRemoval(statusLoss);
          }
        });
      nativeRefresh = pending;
      const done = pending.finally(() => {
        if (nativeRefresh === pending) nativeRefresh = null;
        if (nativeRefreshAgain && !disposed) {
          nativeRefreshAgain = false;
          refreshNative();
        }
        scheduleFirstKeyPoll();
      });
      if (!reportFailure) {
        void done;
        return Promise.resolve();
      }
      return done.then(() => {
        if (refreshError !== null) throw refreshError;
      });
    };
    const refreshNative = (): void => {
      void runNativeRefresh(false);
    };
    retryKeyUpdateRef.current = () => runNativeRefresh(true);
    window.addEventListener('online', refreshNative);
    let lastPowerWakeAt = 0;
    const unsubscribePowerState = onIpcEvent('app.powerState', (state) => {
      if (state !== 'resume' && state !== 'unlock-screen') return;
      const now = Date.now();
      if (now - lastPowerWakeAt < 2_000) return;
      lastPowerWakeAt = now;
      refreshNative();
    });
    const unsubscribeLedgerChange = accountId
      ? subscribeE2eeLedgerChanges(accountId, effectiveWorkspaceId, () => {
          const native = encryptedRuntime;
          if (disposed || retired || firstKeySessionEnded || !native || !nativeLease) return;
          void native
            .status(nativeLease)
            .then(acceptStatus)
            .catch((error: unknown) => {
              if (disposed || retired || firstKeySessionEnded) return;
              const lost = e2eeAccessLoss(error);
              if (lost) handleMemberRemoval(lost);
              else setKeyUpdateWorkspace(effectiveWorkspaceId);
            });
        })
      : () => {};
    // Main recorded a credential-confirmed loss for this workspace. Revocation keeps
    // membership visible, so only this native refresh can surface the exact reason.
    let nativeReopen: Promise<void> | null = null;
    const reopenNative = () => {
      const native = encryptedRuntime;
      if (disposed || retired || firstKeySessionEnded || nativeReopen) return;
      if (!native || !nativeLease || nativeLeasePreallocated) return;
      const leased = nativeLease;
      nativeReopen = native
        .open(leased, undefined, accountId!)
        .then(async (status) => {
          nativeReaderOwner = status.readerOwner;
          if (!disposed && !retired) await acceptStatus(status);
        })
        .catch((error: unknown) => {
          const lost = e2eeAccessLoss(error);
          if (lost && !disposed && !retired) handleMemberRemoval(lost);
          else logRuntimeOperationError('encrypted reader reopen', error);
        })
        .finally(() => {
          nativeReopen = null;
        });
    };
    const unsubscribeAccessLost = onIpcEvent('e2ee.accessLost', ({ workspaceId, reason }) => {
      if (workspaceId !== effectiveWorkspaceId) return;
      if (reason === 'reader-dropped') {
        reopenNative();
        return;
      }
      nativeAccessLossReported = true;
      clearFirstKeyPoll();
      refreshNative();
    });
    let nativeSealingHeld = false;
    const unsubscribeSealingHeld = onIpcEvent('e2ee.sealingHeld', ({ workspaceId, held }) => {
      if (workspaceId !== effectiveWorkspaceId || disposed || retired) return;
      if (held) {
        nativeSealingHeld = true;
        setKeyUpdateWorkspace(effectiveWorkspaceId);
        waitForKey('save');
        refreshNative();
        return;
      }
      const wasHeld = nativeSealingHeld;
      nativeSealingHeld = false;
      setKeyReceptionWait((previous) =>
        previous?.workspaceId === effectiveWorkspaceId && previous.phase === 'save'
          ? null
          : previous
      );
      setKeyUpdateWorkspace((previous) => (previous === effectiveWorkspaceId ? null : previous));
      if (wasHeld) refreshNative();
    });
    let encryptedAccess: ReturnType<typeof createE2eeContent> | null = null;
    let releaseRuntimeCallbacks: (() => void) | undefined;
    const disposeRuntime = (): Promise<void> => {
      if (disposal) return disposal;
      try {
        unsubscribeNativeLedger?.();
      } catch {
        // Optional hint cleanup cannot prevent the reader and runtime from closing.
      }
      unsubscribeNativeLedger = undefined;
      unsubscribeNativeSession?.();
      unsubscribeNativeSession = undefined;
      const pending = (async () => {
        // Fence the native reader while independent renderer cleanup starts.
        // A stuck native call must reach its bounded close; awaiting the content
        // bridge first would hide that incomplete result behind the same call.
        if (!contentDisposal) {
          const contentAttempt = initialization.then(async () => {
            releaseMachineFlockRuntimeCaches(workspaceRuntime);
            const results = await Promise.allSettled([
              workspaceClosed ? undefined : workspaceRuntime?.dispose(),
              contentClosed ? undefined : encryptedAccess?.close(),
            ]);
            const failures: unknown[] = [];
            for (const [index, result] of results.entries()) {
              if (result.status === 'fulfilled') {
                if (index === 0) workspaceClosed = true;
                else contentClosed = true;
              } else {
                const stage = index === 0 ? 'runtime' : 'content';
                if (!reportedCloseFailures.has(stage)) {
                  reportedCloseFailures.add(stage);
                  reportWorkspaceCloseFailure(stage, result.reason);
                }
                failures.push(result.reason);
              }
            }
            if (failures.length)
              throw new AggregateError(failures, 'Workspace content close incomplete');
          });
          contentDisposal = contentAttempt;
          // Re-enter only the failed owners. Successful siblings stay closed.
          void contentAttempt.catch(() => {
            if (contentDisposal === contentAttempt) contentDisposal = undefined;
          });
        }
        const contentAttempt = contentDisposal;
        await nativeReopen;
        if (nativeLease) {
          await encryptedRuntime!.close(nativeLease, accountId!, nativeReaderOwner);
          // A legacy host counts every settled open once per window; closing it
          // again would release another reader of this window and workspace.
          if (!nativeLeasePreallocated) nativeLease = null;
        }
        await initialization;
        // Legacy hosts acquire their lease only after open settles. A capable
        // host was already fenced above; confirm its same pending/actual label.
        if (nativeLease) await encryptedRuntime!.close(nativeLease, accountId!, nativeReaderOwner);
        await contentAttempt;
        nativeLease = null;
        nativeReaderOwner = undefined;
        if (removed && removalScope)
          void resumeEncryptedWorkspaceCleanup(removalScope, true).catch((error) => {
            logRuntimeOperationError('removed workspace cleanup', error);
          });
      })();
      disposal = pending;
      void pending.catch(() => {
        if (disposal === pending) disposal = null;
      });
      return pending;
    };
    const retirement = retirementOwners.create(
      () => ({ native: nativeResource, repo: repoResource }),
      disposeRuntime
    );
    // Logging-only workspace id resolution inputs intentionally stay out of
    // this effect's dependency list. A cached id can create the runtime before
    // the server id arrives; server-id arrival must not tear down that runtime.
    const { workspaceIdSource } = workspaceIdResolutionLogRef.current;
    setControlConnectionState('idle');

    const admit = (descriptor: WorkspaceAdmissionDescriptor) => {
      if (descriptor.workspaceId !== effectiveWorkspaceId) throw new WorkspaceModeMismatchError();
      // A previous authenticated immutable mode can reopen offline. Pins and
      // known encrypted modes remain sticky, even if the server lies. Saving
      // under the current slug also follows a renamed workspace.
      if (!retainWorkspaceModeProof(localStorage, accountId!, workspaceSlug, descriptor)) {
        console.warn('RuntimeProvider: verified workspace admission could not be cached');
      }
      // This window's own writes raise no storage event. Re-read so a later
      // restart sees learned encryption instead of opening provisionally again.
      setModeStorageRevision((value) => value + 1);
      setContentMode({
        accountId,
        workspaceSlug,
        workspaceId: effectiveWorkspaceId,
        descriptor,
      });
      if (!isEncryptedDescriptor(descriptor)) {
        const recovering = admissionFailed;
        if (recovering && !modeVerification) plaintextAdmission = newAdmission();
        admissionFailed = false;
        verifiedOrdinary = true;
        plaintextAdmission.resolve();
        publishPluginAdmission();
        if (recovering && workspaceRuntime && tokenRef.current)
          void workspaceRuntime.setAuthToken(tokenRef.current).catch((error: unknown) => {
            logRuntimeOperationError('resume remote sync after content admission', error);
          });
      }
    };

    const verifyInBackground = (): Promise<void> => {
      if (modeVerification) return modeVerification;
      if (admissionFailed) {
        plaintextAdmission = newAdmission();
      }
      const pending = (async () => {
        let notPlaintext = false;
        try {
          const descriptor = await describeAuthenticatedWorkspace(
            {
              session: platform.identity.session,
              workspaces: platform.e2eeWorkspaces!,
              accountId: accountId!,
              workspaceId: effectiveWorkspaceId,
              signal: initializationAbort.signal,
            },
            null
          );
          if (disposed) return;
          if (descriptor.workspaceId !== effectiveWorkspaceId)
            throw new WorkspaceModeMismatchError();
          // Background verification keeps asking a transiently unavailable host
          // until this initialization ends; the workspace stays unclassified meanwhile.
          await assertNoRetainedEncryptedIdentity({
            runtime: encryptedRuntime,
            storage: localStorage,
            accountId: accountId!,
            workspaceId: effectiveWorkspaceId,
            descriptor,
            signal: initializationAbort.signal,
            deadlineMs: null,
            onStall: ({ code, retry }) => {
              if (!disposed)
                setHostIdentityWait({ workspaceId: effectiveWorkspaceId, code, retry });
            },
            onRecover: () => {
              if (!disposed) setHostIdentityWait(null);
            },
          });
          if (disposed) return;
          if (isEncryptedDescriptor(descriptor)) {
            // Never keep the plaintext data plane for an encrypted workspace:
            // retire it first, then record the mode synchronously as sticky
            // evidence, so any re-initialization waits for admission.
            notPlaintext = true;
            retire();
          }
          admit(descriptor);
        } catch (error) {
          if (disposed) return;
          if (!notPlaintext && !isWorkspaceModeRejection(error)) {
            // Unclassified failures are not evidence of encryption; keep the
            // ordinary Repo. A later send or online edge may verify again.
            logRuntimeOperationError('background workspace mode verification', error);
            if (!verifiedOrdinary) {
              admissionFailed = true;
              modeVerification = null;
              plaintextAdmission.reject(error);
            }
            return;
          }
          logRuntimeOperationError('background workspace mode verification', error);
          retire();
          // The server did not admit this workspace as plaintext (or its encrypted
          // mode could not be recorded). Every later attempt, including Retry, must
          // wait for authoritative admission instead of opening provisionally.
          if (
            !recordWorkspaceModeRejection(
              localStorage,
              accountId!,
              effectiveWorkspaceId,
              describeErrorType(error)
            )
          )
            sessionModeRejectionsRef.current.add(JSON.stringify([accountId, effectiveWorkspaceId]));
          setContentMode(null);
          setRuntimeInitFailure(modeAdmissionFailure(error));
          setControlConnectionState('error');
          setModeStorageRevision((value) => value + 1);
        }
      })();
      modeVerification = pending;
      const settled = () => {
        if (modeVerification === pending) modeVerification = null;
      };
      void pending.then(settled, settled);
      return pending;
    };

    const retryContentAdmission = () => {
      if (requiresAdmission) return;
      if (!modeCloud || !accountId || disposed || retired || verifiedOrdinary) return;
      void waitForContentAdmission(initializationAbort.signal).catch(() => {});
    };
    window.addEventListener('online', retryContentAdmission);

    const retire = () => {
      if (retired) return;
      retired = true;
      releaseMachineFlockRuntimeCaches(workspaceRuntime);
      stopFirstKeyReception();
      setPluginAdmission(null);
      initializationAbort.abort(RUNTIME_DISPOSED_ERROR);
      setRuntime(null);
      setRuntimeInitializing(false);
      clearDocMetaCache();
      clearPresenceStates();
      void retirementOwners.retire(retirement).catch((error: unknown) => {
        logRuntimeOperationError('retire provisional runtime', error);
      });
    };

    const initialization = (async () => {
      let admitting = false;
      let runtimeModulePromise: Promise<typeof import('./create-workspace-runtime')> | undefined;
      try {
        if (disposed) return;
        if (modeCloud && requiresAdmission) {
          // Neither a cached organization nor a developer preference authorizes
          // opening the plaintext data plane of a workspace with encrypted
          // evidence. Resolve the persisted mode first.
          admitting = true;
          const descriptor =
            storedDescriptor ??
            (await describeAuthenticatedWorkspace({
              session: platform.identity.session,
              workspaces: platform.e2eeWorkspaces!,
              accountId: accountId!,
              workspaceId: effectiveWorkspaceId,
              signal: initializationAbort.signal,
            }));
          if (disposed) return;
          if (!storedDescriptor) {
            await assertNoRetainedEncryptedIdentity({
              runtime: encryptedRuntime,
              storage: localStorage,
              accountId: accountId!,
              workspaceId: effectiveWorkspaceId,
              descriptor,
              signal: initializationAbort.signal,
              deadlineMs: WORKSPACE_MODE_ADMISSION_TIMEOUT_MS,
            });
            if (disposed || retired) return;
          }
          admit(descriptor);
          admitting = false;
          if (isEncryptedDescriptor(descriptor)) {
            if (!isElectronRenderer() && !isWebAssemblyCryptoAvailable()) {
              throw new E2eeWebAssemblyUnavailableError();
            }
            const native = encryptedRuntime;
            if (!native) {
              setRuntime(null);
              setRuntimeInitializing(false);
              clearDocMetaCache();
              clearPresenceStates();
              return;
            }
            // A cold removal cannot export a native identity. Only a public locator
            // saved before this host's earlier content open may select old databases.
            const retained = readEncryptedLocalIdentity(accountId!, effectiveWorkspaceId);
            if (retained?.genesisHash === descriptor.genesisHash)
              removalScope = { ...retained, windowId: desktopWindowId() };
            const targetNative = {
              accountId: accountId!,
              workspaceId: effectiveWorkspaceId,
              genesisHash: descriptor.genesisHash,
            };
            await retirementOwners.drain({ native: targetNative });
            if (disposed || retired) return;
            // Retire the previous projection even when the next native open is offline.
            if (removalScope) {
              await resumeEncryptedWorkspaceCleanup(removalScope);
              if (disposed || retired) return;
            }
            nativeResource = targetNative;
            const requestedReader =
              native.readerLeases === 'preallocated-v1' ? crypto.randomUUID() : undefined;
            if (requestedReader) {
              nativeLease = effectiveWorkspaceId;
              nativeReaderOwner = requestedReader;
              nativeLeasePreallocated = true;
            }
            runtimeModulePromise = import('./create-workspace-runtime');
            // Observe an early rejection while opening the workspace. Only
            // consuming the module below makes it a required import.
            void runtimeModulePromise.catch(() => {});
            const status = await native.open(
              effectiveWorkspaceId,
              undefined,
              accountId!,
              requestedReader
            );
            nativeLease = effectiveWorkspaceId;
            if (requestedReader && status.readerOwner !== requestedReader)
              throw new Error('e2ee_reader_owner_mismatch');
            nativeReaderOwner = status.readerOwner;
            nativeResource = { ...targetNative, signingPublicKey: status.signingPublicKey };
            if (disposed || retired) return;
            nativeLedgerStatus = status;
            subscribeNativeLedger();
            unsubscribeNativeSession = platform.identity.session.subscribe(resumeNativeNetwork);
            nativeHasUsableKey = status.hasCurrentKey || status.writeEpoch != null;
            if (status.genesisHash !== descriptor.genesisHash)
              throw new WorkspaceModeMismatchError();
            localIdentity = {
              accountId: accountId!,
              workspaceId: effectiveWorkspaceId,
              genesisHash: status.genesisHash,
              signingPublicKey: status.signingPublicKey ?? '',
            };
            // Missing identity or failed durable locator storage stops before any
            // encrypted content opens. Never fall back to a workspace-only cache.
            retainEncryptedLocalIdentity(localIdentity);
            removalScope = { ...localIdentity, windowId: desktopWindowId() };
            const appServerOwnsStreams = getElectronIpcBridgeOverride()?.appServerStreams === true;
            const prefetchedStreamsToken =
              !appServerOwnsStreams &&
              nativeHasUsableKey &&
              typeof native.contentStreamsToken === 'function'
                ? native.contentStreamsToken(effectiveWorkspaceId).catch((error: unknown) => {
                    const lost = e2eeAccessLoss(error);
                    if (lost) handleMemberRemoval(lost);
                    return null;
                  })
                : undefined;
            await resumeEncryptedWorkspaceCleanup(removalScope);
            void retryRetiredEncryptedWorkspaceCleanup(removalScope).catch((error) => {
              logRuntimeOperationError('retired encrypted workspace cleanup', error);
            });
            if (disposed || retired) return;
            if (!nativeHasUsableKey) {
              firstKeyWaiting = true;
              waitForKey('open');
              const checkSession = () => {
                const session = platform.identity.session.get();
                if (
                  (session.status === 'unauthenticated' && !session.uncertain) ||
                  (session.status === 'authenticated' && session.user.id !== accountId)
                ) {
                  firstKeySessionEnded = true;
                  stopFirstKeyReception();
                }
              };
              unsubscribeFirstKeySession = platform.identity.session.subscribe(checkSession);
              checkSession();
              setRuntime(null);
              clearDocMetaCache();
              clearPresenceStates();
              // Keep the route and its manual check available after polling stops.
              refreshNative();
              return;
            }
            refreshNative();
            encryptedAccess = createE2eeContent({
              runtime: native,
              workspaceId: effectiveWorkspaceId,
              genesisHash: descriptor.genesisHash,
              epoch: status.writeEpoch ?? status.epoch,
              rotationRequired: status.rotationRequired,
              ...(prefetchedStreamsToken ? { prefetchedStreamsToken } : {}),
              onKeyUpdateRequired: (source) => {
                if (disposed || retired) return;
                if (source === 'seal-complete') {
                  nativeSealingHeld = false;
                  setKeyReceptionWait((previous) =>
                    previous?.workspaceId === effectiveWorkspaceId ? null : previous
                  );
                  return;
                }
                setKeyUpdateWorkspace(effectiveWorkspaceId);
                if (source === 'seal') {
                  nativeSealingHeld = true;
                  waitForKey('save');
                }
              },
              onPhase: (phase) => {
                if (disposed || retired) return;
                if (phase === 'ready' || phase === 'closed')
                  setKeyReceptionWait((previous) =>
                    previous?.workspaceId === effectiveWorkspaceId ? null : previous
                  );
              },
              onLateInstallation: () => {
                if (disposed || retired) return;
                refreshNative();
              },
              onMemberRemoved: handleMemberRemoval,
              authToken: () => tokenRef.current,
            });
            encryptedAccess.updateStatus(status);
          }
        } else if (modeCloud && storedDescriptor) {
          admitting = true;
          admit(storedDescriptor);
          admitting = false;
        } else if (modeCloud && accountId) {
          void verifyInBackground();
        }
        const targetRepo = {
          workspaceId: effectiveWorkspaceId,
          ...(localIdentity ? { identity: localIdentity } : {}),
        };
        await retirementOwners.drain({ repo: targetRepo });
        if (disposed || retired) return;
        // If the user requested a cache clear before the last reload, delete all
        // lody* IndexedDB + Cache Storage now — before the runtime opens the repo
        // DB, while nothing holds those databases open. No-op on normal boots.
        await maybeClearLodyCacheOnBoot([
          ...(localIdentity
            ? [
                roostHistoryDatabase(encryptedLocalInstance(localIdentity)),
                encryptedRoostReplicaDbName(encryptedLocalInstance(localIdentity)),
              ]
            : []),
          `lody-loro-repo-db-${effectiveWorkspaceId}`,
          `lody-loro-stream-cursors-${effectiveWorkspaceId}`,
        ]);
        if (disposed || retired) {
          return;
        }
        const eagerSyncSurface = resolveRuntimeEagerSyncSurface();
        console.info('RuntimeProvider: creating workspace runtime', {
          workspaceSlug,
          workspaceId: effectiveWorkspaceId,
          workspaceIdSource,
          eagerSyncSurface,
        });
        repoResource = targetRepo;
        // loro-repo/streams-crdt/flock stay out of the boot chunk: this provider
        // module is statically reachable from the root route, so the workspace
        // runtime stack loads only once a workspace runtime is actually needed.
        markTodayWindowBoot('runtime-start');
        let runtimeModule: typeof import('./create-workspace-runtime');
        try {
          runtimeModule = await (runtimeModulePromise ?? import('./create-workspace-runtime'));
        } catch (error) {
          if (!disposed && !retired && startup)
            await startup.recover(error, initializationAbort.signal);
          throw error;
        }
        const { createWorkspaceRuntime } = runtimeModule;
        markTodayWindowBoot('runtime-module');
        const detachedCallbacks = createDetachedRuntimeCallbacks({
          ...(!isLocalPlatform && !encryptedAccess && !storedDescriptor
            ? { waitForContentAdmission }
            : {}),
          getWorkspaceRole: () => {
            const workspacesState = platform.workspaces?.state.get();
            if (workspacesState?.status !== 'ready') return null;
            return (
              workspacesState.workspaces.find((ws) => ws.id === effectiveWorkspaceId)?.role ?? null
            );
          },
          getAuthorizedMachineIds: () => {
            const snapshot = authorizedMachineIdsRef.current;
            return snapshot?.workspaceId === effectiveWorkspaceId ? snapshot.machineIds : null;
          },
          readDocMetaCache: (repo, signal) => waitForDocMetaCache(store, repo, signal),
          ...(telemetryEnabled
            ? {
                onAnalyticsEvent: (event: {
                  name: string;
                  properties?: Record<string, unknown>;
                }) => {
                  capturePostHogEvent(postHogRef.current, event.name, event.properties);
                },
              }
            : {}),
          onControlConnectionStateChange: (state) => {
            if (disposed || retired) {
              return;
            }
            if (state === 'idle' || state === 'connecting' || state === 'syncing') {
              setControlConnectionState(state);
              return;
            }
            if (state === 'online') {
              setControlConnectionState('online');
              setRuntimeInitializing(false);
              return;
            }
            setControlConnectionState(state);
            setRuntimeInitializing(false);
          },
          onPresenceSnapshot: (states) => {
            if (disposed || retired) {
              return;
            }
            setPresenceStates(states);
          },
          onDuplicateMachineIds: (machineIds) => {
            if (disposed || retired) {
              return;
            }
            setDuplicateMachineIds(machineIds);
          },
          onPresenceSyncStateChange: (state) => {
            if (disposed || retired) {
              return;
            }
            setPresenceSyncState(state);
          },
        });
        releaseRuntimeCallbacks = detachedCallbacks.release;
        workspaceRuntime = await createWorkspaceRuntime({
          content: encryptedAccess?.content ?? { mode: 'plaintext' },
          ...(encryptedAccess
            ? {
                e2ee: encryptedAccess.e2ee,
                e2eeLocalIdentity: localIdentity,
                ...(nativeLedgerStatus?.deviceId
                  ? { e2eeDeviceId: nativeLedgerStatus.deviceId }
                  : {}),
              }
            : {}),
          signal: initializationAbort.signal,
          accountId,
          workspaceSlug,
          workspaceId: effectiveWorkspaceId,
          apiBaseUrl: API_BASE_URL,
          ...(!isLocalPlatform &&
          !encryptedAccess &&
          platform.capabilities.has('teamSharing') &&
          platform.sessionAccess
            ? {
                streamsReadAccess: {
                  session: platform.identity.session,
                  port: platform.sessionAccess,
                },
              }
            : {}),
          eagerSyncSurface,
          backgroundWork: !isTodayWindow(),
          // Platform assembly is the only authority for room topology. Do not
          // re-probe Electron or cloud configuration inside the runtime.
          syncMode: encryptedAccess ? 'cloud' : runtimeSyncMode,
          ...detachedCallbacks.callbacks,
        });
        if (disposed || retired) {
          // The owner's cleanup or the retirement chain disposes it once.
          return;
        }
        markTodayWindowBoot('runtime-ready');
        setRuntime(workspaceRuntime);
        publishPluginAdmission();
        // Local runtime (IndexedDB-backed Loro repo) is ready — unblock UI
        // rendering immediately. WebSocket sync state is tracked separately
        // via lodyControlConnectionStateAtom.
        setRuntimeInitializing(false);
        const initialAuthToken = tokenRef.current;
        if (initialAuthToken) {
          void workspaceRuntime.setAuthToken(initialAuthToken).catch((error: unknown) => {
            logRuntimeOperationError('start remote sync after local repo ready', error);
          });
        }
        console.info('RuntimeProvider: workspace runtime local repo ready', {
          workspaceSlug,
          workspaceId: effectiveWorkspaceId,
          workspaceIdSource,
        });
      } catch (error) {
        logRuntimeOperationError('runtime initialization', error);
        if (disposed || retired) {
          return;
        }
        setRuntime(null);
        const lost = e2eeAccessLoss(error);
        if (lost) {
          handleMemberRemoval(lost);
          return;
        }
        if (
          error instanceof E2eeWebAssemblyUnavailableError ||
          personalHostFailureCode(error) === 'wasm-unavailable'
        ) {
          setRuntimeInitFailure({
            workspaceSlug,
            errorType: E2eeWebAssemblyUnavailableError.name,
            workspaceId: effectiveWorkspaceId,
            modeAdmission: { workspaceId: effectiveWorkspaceId, knownEncrypted: true },
          });
        } else if (admitting) {
          // Only a failed admission withdraws the mode; an ordinary runtime
          // failure keeps the pre-E2EE workspace failure presentation.
          setContentMode(null);
          setRuntimeInitFailure(modeAdmissionFailure(error));
        } else {
          setRuntimeInitFailure({
            workspaceSlug,
            errorType: describeErrorType(error),
            ...(personalHostFailureCode(error) === 'network' &&
            platform.identity.session.get().status !== 'authenticated'
              ? { awaitingLogin: true as const }
              : {}),
          });
        }
        setControlConnectionState('error');
        setRuntimeInitializing(false);
      }
    })();

    return () => {
      console.info('RuntimeProvider: cleanup runtime', {
        workspaceSlug,
      });
      disposed = true;
      releaseRuntimeCallbacks?.();
      releaseRuntimeCallbacks = undefined;
      releaseMachineFlockRuntimeCaches(workspaceRuntime);
      stopFirstKeyReception();
      window.removeEventListener('online', retryContentAdmission);
      window.removeEventListener('online', refreshNative);
      unsubscribePowerState();
      unsubscribeLedgerChange();
      unsubscribeAccessLost();
      unsubscribeSealingHeld();
      initializationAbort.abort(RUNTIME_ABORT_REASON);
      setPluginAdmission(null);
      setRuntime(null);
      setControlConnectionState('idle');
      // Reset to true for next initialization cycle
      setRuntimeInitializing(true);
      clearDocMetaCache();
      clearPresenceStates();
      if (effectiveWorkspaceId) {
        getCanonicalWorkspaceTransportProvider()?.disposeWorkspace?.(effectiveWorkspaceId);
      }
      void retirementOwners.retire(retirement).catch((error: unknown) => {
        logRuntimeOperationError('cleanup dispose', error);
      });
    };
  }, [
    accountId,
    clearDocMetaCache,
    clearPresenceStates,
    isLocalPlatform,
    modeCloud,
    runtimeSyncMode,
    platform.e2eeWorkspaces,
    platform.identity.session,
    setContentMode,
    savedModeErrorType,
    requiresAdmission,
    setControlConnectionState,
    setRuntimeInitializing,
    setRuntime,
    setRuntimeInitFailure,
    startup,
    setPresenceStates,
    setDuplicateMachineIds,
    setPresenceSyncState,
    store,
    telemetryEnabled,
    workspaceSlug,
    effectiveWorkspaceId,
    runtimeSettingReady,
    admissionRetry,
    retryAdmission,
  ]);

  useEffect(() => {
    if (!runtime) {
      setControlConnectionState('idle');
      return;
    }
    if (runtime.accountId !== accountId) return;
    if (!token) {
      setControlConnectionState('idle');
      void runtime.setAuthToken(null).catch((error: unknown) => {
        logRuntimeOperationError('clear auth token', error);
      });
      return;
    }
    void runtime.setAuthToken(token).catch((error: unknown) => {
      logRuntimeOperationError('set auth token', error);
    });
  }, [accountId, runtime, setControlConnectionState, token]);

  useEffect(() => {
    if (!runtime || !localProbeAttempted) {
      return;
    }
    runtime.setLocalMachineId((localProbeResult?.machineId ?? null) as MachineId | null);
  }, [localProbeAttempted, localProbeResult?.machineId, runtime]);

  // Listen for browser online/offline events and update the browserOnlineAtom
  useEffect(() => {
    const handleOnline = () => setBrowserOnline(true);
    const handleOffline = () => setBrowserOnline(false);

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, [setBrowserOnline]);

  const { t } = useTranslation();
  const [checkingKey, setCheckingKey] = useState(false);
  const [keyCheckError, setKeyCheckError] = useState(false);
  const keyCheckGenerationRef = useRef(0);

  const openKeyWait = Boolean(
    keyReceptionWait &&
    keyReceptionWait.phase === 'open' &&
    runtime === null &&
    keyReceptionWait.workspaceId === effectiveWorkspaceId &&
    keyReceptionWait.accountId === accountId &&
    keyReceptionWait.workspaceSlug === workspaceSlug
  );
  useEffect(() => {
    keyCheckGenerationRef.current += 1;
    setCheckingKey(false);
    setKeyCheckError(false);
  }, [openKeyWait, keyReceptionWait, effectiveWorkspaceId, accountId]);
  const triggerKeyCheckAgain = () => {
    if (checkingKey) return;
    const generation = ++keyCheckGenerationRef.current;
    setCheckingKey(true);
    setKeyCheckError(false);
    void retryKeyUpdateRef
      .current()
      .catch(() => {
        if (keyCheckGenerationRef.current === generation) setKeyCheckError(true);
      })
      .finally(() => {
        if (keyCheckGenerationRef.current === generation) setCheckingKey(false);
      });
  };
  const saveKeyNotice =
    keyReceptionWait &&
    keyReceptionWait.phase === 'save' &&
    keyReceptionWait.workspaceId === effectiveWorkspaceId &&
    keyReceptionWait.accountId === accountId &&
    keyReceptionWait.workspaceSlug === workspaceSlug &&
    keyUpdateWorkspace === runtime?.workspaceId &&
    runtime?.workspaceId === effectiveWorkspaceId &&
    runtime?.workspaceSlug === workspaceSlug ? (
      <WorkspaceKeyReceptionNotice
        workspaceId={effectiveWorkspaceId}
        waiting={keyReceptionWait}
        checking={checkingKey}
        checkError={keyCheckError}
        onCheckAgain={triggerKeyCheckAgain}
      />
    ) : null;

  const switchWorkspaceFromKeyWait = () => {
    if (!router) return;
    const workspacesState = platform.workspaces?.state.get();
    const others =
      workspacesState?.status === 'ready'
        ? workspacesState.workspaces.filter((item) => item.id !== effectiveWorkspaceId)
        : [];
    const ordinarySlug = getPreferredOrdinaryWorkspaceSlug(
      workspacesState?.status === 'ready'
        ? others.find((item) => item.id === workspacesState.activeWorkspaceId)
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
    void router.navigate(
      fallbackSlug
        ? { to: '/$workspaceName/chat', params: { workspaceName: fallbackSlug } }
        : { to: '/workspace/create', search: { allowExisting: true } }
    );
  };

  if (openKeyWait) {
    return (
      <div data-testid="e2ee-waiting-key-view" {...stylex.props(styles.waitingPage)}>
        <Card.Root {...stylex.props(styles.waitingCard)}>
          <div {...stylex.props(styles.waitingBody)}>
            <div {...stylex.props(styles.waitingHeader)}>
              <Spinner size="small" />
              <h2 {...stylex.props(styles.waitingTitle)}>{t('e2ee.access.waitingKey.title')}</h2>
            </div>
            <p role="status" {...stylex.props(styles.waitingText)}>
              {t('e2ee.content.receivingNewKeySlow')}
            </p>
            {keyCheckError && (
              <p
                role="alert"
                data-testid="e2ee-waiting-key-error"
                {...stylex.props(styles.waitingError)}
              >
                {t('e2ee.access.waitingKey.checkFailed')}
              </p>
            )}
            <div {...stylex.props(styles.waitingActions)}>
              <Button
                type="button"
                variant="primary"
                data-testid="e2ee-waiting-key-check"
                disabled={checkingKey}
                onClick={() => {
                  if (checkingKey) return;
                  const generation = ++keyCheckGenerationRef.current;
                  setCheckingKey(true);
                  setKeyCheckError(false);
                  void retryKeyUpdateRef
                    .current()
                    .catch(() => {
                      if (keyCheckGenerationRef.current === generation) setKeyCheckError(true);
                    })
                    .finally(() => {
                      if (keyCheckGenerationRef.current === generation) setCheckingKey(false);
                    });
                }}
              >
                {checkingKey && <Spinner size="small" />}
                {t('e2ee.content.retryHostIdentity')}
              </Button>
              {router && effectiveWorkspaceId && (
                <Button
                  type="button"
                  variant="secondary"
                  onClick={() =>
                    void router.navigate({
                      to: '/workspace/e2ee/$workspaceId',
                      params: { workspaceId: effectiveWorkspaceId },
                      search: { blocked: true },
                    })
                  }
                >
                  {t('e2ee.content.otherWays')}
                </Button>
              )}
              {router && (
                <Button type="button" variant="ghost" onClick={switchWorkspaceFromKeyWait}>
                  {t('e2ee.lostAccess.back')}
                </Button>
              )}
            </div>
          </div>
        </Card.Root>
      </div>
    );
  }

  return (
    <>
      {saveKeyNotice}
      {hostIdentityWait?.workspaceId === effectiveWorkspaceId && (
        <WorkspaceHostIdentityNotice
          code={hostIdentityWait.code}
          onRetry={hostIdentityWait.retry}
        />
      )}
      <ClientPluginHostProvider
        admission={
          pluginAdmission &&
          pluginAdmission.runtime === runtime &&
          pluginAdmission.accountId === accountId &&
          pluginAdmission.workspaceSlug === workspaceSlug &&
          pluginAdmission.workspaceId === effectiveWorkspaceId &&
          !pluginAdmission.signal.aborted &&
          !savedMode.error &&
          (!verifiedDescriptor ||
            !isEncryptedDescriptor(verifiedDescriptor) ||
            pluginAdmission.genesis === verifiedDescriptor.genesisHash)
            ? pluginAdmission
            : null
        }
      >
        {children}
      </ClientPluginHostProvider>
      <SessionPendingSendsHost runtime={runtime} />
    </>
  );
}
