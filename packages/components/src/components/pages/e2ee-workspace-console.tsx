import { useBrowserRecovery } from '@/hooks/use-browser-recovery';
import { useDocumentVisible } from '@/hooks/use-document-visible';
import { useE2eeDeviceNotes } from '@/hooks/use-e2ee-device-notes';
import { useEncryptedWorkspaceAccess } from '@/hooks/use-encrypted-workspace-access';
import { useIsHandheldScanner } from '@/hooks/use-mobile';
import { useNameList } from '@/hooks/use-name-list';
import { recordE2eeArrival } from '@/lib/e2ee-setup-state';
import { setE2eeWorkspaceAccess } from '@/lib/e2ee-workspace-access';
import { toast } from '@/lib/toast';
import { colors as uiColors } from '@lody/ui/tokens/colors.stylex';
import { text as uiText } from '@lody/ui/tokens/scales.stylex';
import { themeSpace as appSpace } from '../../style/theme-scale.stylex';
import * as stylex from '@stylexjs/stylex';
import { E2eeFinishJoining } from '@/components/e2ee/e2ee-finish-joining';
import { E2eeAutomaticPairingPage } from '@/components/pages/e2ee-automatic-pairing';
import {
  E2eeRemoteMachineDisclosure,
  E2eeRemoteMachinePairing,
} from '@/components/pages/e2ee-remote-machine-pairing';
import { E2eeAddDeviceCard } from '@/components/pages/e2ee-add-device-card';
import { E2eeIdentityRecovery } from '@/components/pages/e2ee-identity-recovery';

import { E2eeTeamSettingsHost } from '@/components/settings/e2ee-team-settings';
import { desktopWindowId } from '@/lib/desktop-window';
import { notifyE2eeLedgerChanged } from '../../providers/e2ee-runtime-notifications';
import { createWorkspaceRuntimeRetirements } from '../../providers/workspace-runtime-retirements';
import { readEncryptedLocalIdentity, type E2eeLocalDataScope } from '@/lib/e2ee-local-data';
import {
  e2eeAccessLoss,
  isE2eeMemberRemoved,
  retainEncryptedWorkspaceCleanup,
  resumeEncryptedWorkspaceCleanup,
} from '@/lib/e2ee-member-removal';
import { useNavigate } from '@tanstack/react-router';
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from 'react';
import { Result } from 'effect';
import { Alert } from '@lody/ui/alert';
import { useSetAtom } from 'jotai';
import { RouteMessage } from '@/components/route-message';
import { useE2eeRecoverySection } from '@/components/settings/e2ee/recovery-host';
import type { LedgerDevices } from '@/components/settings/e2ee/backed-up-elsewhere';
import {
  RecoverySectionPlacementContext,
  useRecoveryPort,
  type RecoveryPlan,
} from '@/components/settings/e2ee/recovery-port';
import type { E2eeLostAccessProps } from './e2ee-lost-access';
import type { E2eeWorkspaceRemoval } from './e2ee-workspace-removal';
import { useTranslation } from 'react-i18next';
import { usePlatform, usePlatformSession, usePlatformWorkspaces } from '@lody/platform/react';
import type { E2eeRuntimeStatus } from '@lody/platform';
import type { WorkspaceId } from '@lody/shared';
import {
  getPreferredOrdinaryWorkspaceSlug,
  isNavigableWorkspaceSlug,
  readPreferredWorkspaceSlug,
} from '@/lib/workspace';
import type { WorkspaceModeDescriptor } from '@lody/cloud-api';
import { setWorkspaceContextAtom } from '@/atoms';
import { mintAdmittedWorkspaceTicket } from '@/atoms/workspace-context';
import { runtimeInitializingAtom } from '@/atoms/control-connection';
import { useE2eeAccountId } from '@/lib/e2ee-account';
import { E2eeAccountPairingKeyRetry } from '@/components/pages/e2ee-account-pairing-key-retry';
import { isElectronRenderer } from '@/lib/electron';
import { lacksWasmCrypto } from '@/lib/lacks-wasm-crypto';
import { isNativeAppShell } from '@/lib/native-platform';
import { E2eeDeviceApprovalGuide } from '@/components/pages/e2ee-device-approval-guide';
import { E2eeLedgerAudit } from '@/components/pages/e2ee-ledger-audit';
import {
  E2eeWorkspaceControlPage,
  type E2eeControlPresentation,
  type E2eeMemberProfile,
} from '@/components/pages/e2ee-workspace-control-page';
import { E2eeConsoleSection, type E2eeConsoleTab } from '@/components/pages/e2ee-console-section';
import {
  appendLedgerHistory,
  bytesToHex,
  hostLedgerHistory,
  type VerifiedLedgerHistory,
} from '@/lib/e2ee-ledger-history';
import { auditLedgerHistory, mergeAuditedLedgerHistory } from '@/lib/e2ee-ledger-audit';
import {
  readE2eeGenesisPin,
  readWorkspaceModeEvidence,
  recoverE2eeWorkspaceIdentity,
  repairUnreadableE2eeCaches,
  resetObservedLedgerProgress,
  retainEncryptedWorkspaceMode,
  readObservedLedgerTip,
  retainObservedLedgerTip,
} from '@/lib/e2ee-workspace-storage';
import {
  classifyE2eeControlFailure,
  personalHostFailureCode,
  e2eeControlDiagnostics,
  type E2eeControlFailure,
} from '@/lib/e2ee-control-failure';
import { ledgerStateDigest } from '@lody/e2ee-core/protocol';
import { useOptionalAuthenticatedConvex } from '../../hooks/use-authenticated-convex';
import {
  E2EE_WORKSPACE_ACTION_TIMEOUT_MS,
  E2eeAccountUnavailableError,
  E2eeWebAssemblyUnavailableError,
} from '../../providers/cloud-e2ee-workspaces';

// Retain actual incomplete reader owners across control-page unmounts.
const retiredReaders = createWorkspaceRuntimeRetirements();

// Account-pairing joins by account and workspace, across control-page remounts, so a
// remount neither forgets the join nor asks the host for keys again. A failed key
// request waits for the user's retry. Cleared when the account changes.
type AccountPairingJoin = {
  request?: Promise<boolean>;
  failed?: boolean;
  /** The person's own recovery opened it, and they go on to this part of it. */
  restored?: 'chat' | 'devices';
  cancel?: () => void;
};
const ACCOUNT_PAIRING_KEY_RETRY_MS = [300, 600, 1200, 2000, 4000, 8000, 15000, 30000] as const;
const accountPairingJoins = new Map<string, AccountPairingJoin>();
let accountPairingAccount: string | null | undefined;
/** Long enough to read two sentences with a few names. */
const OPENED_TOAST_MS = 10_000;

export interface E2eeWorkspaceConsoleProps {
  workspaceId: string;
  /** `page`: the full-screen route for a workspace this device cannot open, outside any
   * open workspace. `encryption` and `members`: the Settings pages of the open
   * workspace, which keep its context. Each owns exactly one control reader. */
  presentation: E2eeControlPresentation;
  /** `page`: the workspace was already refused, so the page stays even if it reads well. */
  blocked?: boolean;
  /** The section to bring into view first; `members` sends a working page to Members. */
  initialTab?: E2eeConsoleTab;
  /** Opens a section this presentation does not draw. */
  openSection?: (tab: E2eeConsoleTab) => (() => void) | undefined;
  /** Settings > Members: what to show while there is no ledger to read. */
  membersFallback?: ReactNode;
  /** Billing steps of a join approval, where the host has them. */
  teamBilling?: Pick<
    ComponentProps<typeof E2eeTeamSettingsHost>,
    'onOpenBilling' | 'onRefreshBilling'
  >;
  /** `encryption`: tells the recovery section about a backup made on another device. */
  ledgerDevices?: LedgerDevices;
  /** Opens another workspace's own recovery settings. */
  onOpenOtherWorkspace?: (workspaceId: string) => void;
  /** Host-owned content, wrapped in `E2eeConsoleSection`. */
  sections?: ReactNode;
  /** Host app-update check, shown on failures that an update resolves. */
  onCheckForUpdates?: () => void;
  /** Ordinary account deletion/leave for a device with no approval; absent when the
   * host has no account workspaces. The server decides who may use either. */
  workspaceRemoval?: E2eeWorkspaceRemoval;
}

/** The verified ledger's reader behind Settings > Encryption, Settings > Members and the
 * full-screen page. It owns its account/workspace control reader and the retirement rules
 * recorded in `routes/workspace/e2ee/AGENTS.md` in every presentation. */
export function E2eeWorkspaceConsole({
  workspaceId,
  presentation,
  blocked = false,
  initialTab,
  openSection,
  membersFallback,
  teamBilling,
  ledgerDevices,
  onOpenOtherWorkspace,
  sections,
  onCheckForUpdates,
  workspaceRemoval,
}: E2eeWorkspaceConsoleProps) {
  const platform = usePlatform();
  const { t } = useTranslation();
  const session = usePlatformSession();
  const workspaces = usePlatformWorkspaces();
  const { unopened } = useEncryptedWorkspaceAccess();
  const accountId = useE2eeAccountId();
  const port = platform.e2eeWorkspaces;
  const deviceNotes = useE2eeDeviceNotes(workspaceId);
  const navigate = useNavigate();
  const clearWorkspace = useSetAtom(setWorkspaceContextAtom);
  const setRuntimeInitializing = useSetAtom(runtimeInitializingAtom);
  // Restoring from a backup uses this host's recovery port (desktop main, Web or the
  // mobile webview) while the recovery switch is on.
  const recoveryPort = useRecoveryPort();
  const DefaultRecoverySection = useE2eeRecoverySection();
  useLayoutEffect(() => {
    // The full-screen page has no workspace; Settings stays inside the open one.
    if (presentation === 'page') clearWorkspace({ slug: null, workspaceId: null });
  }, [clearWorkspace, presentation]);
  const [generation, setGeneration] = useState(0);
  const [directoryRevision, setDirectoryRevision] = useState(0);
  // The joining device starts on the approval guide; details reveal the full ledger page.
  const [showDetails, setShowDetails] = useState(false);
  // A revoked identity is reopened once without it; a second refusal is final.
  const revokedRetry = useRef<string | null>(null);
  useEffect(() => {
    const reconnect = () => setGeneration((value) => value + 1);
    window.addEventListener('online', reconnect);
    return () => window.removeEventListener('online', reconnect);
  }, []);
  /** What the account's backup can do on this device. A plan nobody read rules nothing out. */
  const [backup, setBackup] = useState<{
    accountId?: string | null;
    passkeyAvailable?: boolean;
    plan?: RecoveryPlan;
  }>({});
  const ownBackup = backup.accountId === accountId ? backup : undefined;
  const visible = useDocumentVisible();
  useEffect(() => {
    if (!recoveryPort || presentation !== 'page' || !visible) return undefined;
    let live = true;
    const know = (answer: Pick<typeof backup, 'passkeyAvailable' | 'plan'>) => {
      if (live)
        setBackup((known) => ({
          ...(known.accountId === accountId ? known : undefined),
          accountId,
          ...answer,
        }));
    };
    void recoveryPort.passkeyAvailable().then(
      (passkeyAvailable) => know({ passkeyAvailable }),
      () => undefined
    );
    void recoveryPort.plan().then(
      (plan) => know({ plan }),
      () => undefined
    );
    return () => {
      live = false;
    };
    // Asked again once the connection is back, and whenever the person comes back to this
    // page: recovery may have been set up on another device meanwhile.
  }, [accountId, generation, presentation, recoveryPort, visible]);
  const identity = JSON.stringify([accountId, workspaceId]);
  const scope = JSON.stringify([accountId, workspaceId, generation]);
  const scopeRef = useRef(scope);
  const readOwner = useRef<{ publish?: () => Promise<void>; authChanged?: () => void } | null>(
    null
  );
  const auth = useOptionalAuthenticatedConvex();
  const liveAuth = useRef({ auth, session });
  useLayoutEffect(() => {
    liveAuth.current = { auth, session };
    readOwner.current?.authChanged?.();
  }, [auth, session]);
  scopeRef.current = scope;
  const [audited, setAudited] = useState<{
    identity: string;
    history: VerifiedLedgerHistory;
  } | null>(null);
  const [fullHistoryLoad, setFullHistoryLoad] = useState<{
    identity: string;
    loading: boolean;
    error: string | null;
  } | null>(null);
  const fullHistoryAbort = useRef<AbortController | null>(null);
  useEffect(() => {
    return () => {
      fullHistoryAbort.current?.abort();
      fullHistoryAbort.current = null;
    };
  }, [identity]);
  const [state, setState] = useState<{
    scope: string;
    identity: string;
    descriptor: Extract<WorkspaceModeDescriptor, { contentMode: 'e2ee' }> | null;
    history: VerifiedLedgerHistory | null;
    loading: boolean;
    failure: E2eeControlFailure | null;
    custodyFailure?: string;
    offline?: boolean;
    removed?: boolean;
    nativeStatus?: E2eeRuntimeStatus;
  }>({ scope, identity, descriptor: null, history: null, loading: true, failure: null });
  useEffect(() => {
    let disposed = false;
    let unsubscribeLedger: (() => void) | undefined;
    let hostAccessStarted = false;
    let hostOpened = false;
    let nativeAcquisition: Promise<E2eeRuntimeStatus | undefined> | undefined;
    let readerOwner: string | undefined;
    let readerPreallocated = false;
    let readerGenesis: string | undefined;
    let cleanup: E2eeLocalDataScope | null = null;
    let nativeFailure: E2eeControlFailure | null = null;
    let pairsMeanwhile = false;
    const retirement = retiredReaders.create(
      () => ({
        native:
          hostAccessStarted && accountId
            ? { accountId, workspaceId, genesisHash: readerGenesis }
            : undefined,
      }),
      async () => {
        // Fence a preallocated cold open before joining its actual settlement.
        if (hostOpened) {
          await port!.runtime!.close(workspaceId, accountId!, readerOwner);
          // A legacy host counts every settled open once per window; closing it
          // again would release another reader of this window and workspace.
          if (!readerPreallocated) hostOpened = false;
        }
        // Join only actual native acquisition. Public describe/history can stay
        // offline after this reader is confirmed closed; they own no host lease.
        await nativeAcquisition?.then(
          () => undefined,
          () => undefined
        );
        if (hostOpened) await port!.runtime!.close(workspaceId, accountId!, readerOwner);
        hostOpened = false;
      }
    );
    const closeHost = () => retiredReaders.retire(retirement);
    // Keep the full failure in its retirement owner, never serialize its opaque
    // custody/cleanup cause into browser diagnostics.
    const reportClose = () => console.error('E2EE control reader close incomplete');
    setState((previous) =>
      previous.identity === identity
        ? { ...previous, scope, loading: Boolean(port && accountId), failure: null }
        : {
            scope,
            identity,
            descriptor: null,
            history: null,
            loading: Boolean(port && accountId),
            failure: null,
          }
    );
    if (!port || !accountId) return undefined;
    const owner: NonNullable<typeof readOwner.current> = {};
    readOwner.current = owner;
    const isCurrent = () => !disposed && scopeRef.current === scope && readOwner.current === owner;
    const initialAuth = liveAuth.current.auth;
    void (async () => {
      try {
        if (lacksWasmCrypto()) {
          throw new E2eeWebAssemblyUnavailableError();
        }
        const retained = readEncryptedLocalIdentity(accountId, workspaceId);
        if (retained) cleanup = { ...retained, windowId: desktopWindowId() };
        if (port.runtime) {
          const runtime = port.runtime;
          try {
            readWorkspaceModeEvidence(localStorage, accountId, workspaceId);
          } catch {
            await recoverE2eeWorkspaceIdentity({
              storage: localStorage,
              accountId,
              workspaceId,
              runtime,
              isCurrent: () => !disposed && scopeRef.current === scope,
            });
          }
          const pin = readE2eeGenesisPin(localStorage, accountId, workspaceId);
          readerGenesis = pin ?? undefined;
          await retiredReaders.drain({
            native: { accountId, workspaceId, genesisHash: readerGenesis },
          });
          if (disposed) return;
          hostAccessStarted = true;
          let status;
          try {
            nativeAcquisition = (async () => {
              const observedCheckpoint =
                readObservedLedgerTip(localStorage, accountId, workspaceId) ?? undefined;
              const openNative = async () => {
                if (disposed) return undefined;
                readerOwner =
                  runtime.readerLeases === 'preallocated-v1' ? crypto.randomUUID() : undefined;
                if (readerOwner) hostOpened = readerPreallocated = true;
                const opened = await runtime.open(
                  workspaceId,
                  observedCheckpoint,
                  accountId,
                  readerOwner
                );
                hostOpened = true;
                if (readerOwner && opened.readerOwner !== readerOwner)
                  throw new Error('e2ee_reader_owner_mismatch');
                readerOwner = opened.readerOwner;
                readerGenesis = opened.genesisHash;
                return opened;
              };
              try {
                return await openNative();
              } catch (openError) {
                if (!pin || personalHostFailureCode(openError) !== 'missing-binding')
                  throw openError;
                try {
                  await runtime.recordCreated({ workspaceId, genesisHash: pin });
                } catch (recordError) {
                  // Portable read-open does not implement desktop creation repair.
                  // All binding/custody failures still stop this read.
                  if (personalHostFailureCode(recordError) !== 'unsupported') throw recordError;
                  throw openError;
                }
                return openNative();
              }
            })();
            status = await nativeAcquisition;
          } catch (error) {
            // Availability failures retain the original read-only verification path,
            // including its genesis pin and observed-checkpoint checks.
            if (
              classifyE2eeControlFailure(error).kind !== 'approval-required' &&
              (!(error instanceof Error) ||
                !/\be2ee_(?:missing-binding|custody_unavailable|account_unavailable|closed)\b/.test(
                  error.message
                ))
            )
              throw error;
            nativeFailure = classifyE2eeControlFailure(error);
            // Render automatic pairing / QR scan immediately instead of blocking on
            // public describe + history; those still finish below to verify continuity.
            if (
              !disposed &&
              nativeFailure.kind === 'approval-required' &&
              runtime.startAutomaticPairing &&
              (!pin || nativeFailure.code === 'device-revoked')
            ) {
              pairsMeanwhile = true;
              setState((previous) =>
                previous.scope === scope
                  ? { ...previous, loading: false, failure: nativeFailure }
                  : previous
              );
            }
          }
          if (status) {
            if (disposed) {
              return;
            }
            const descriptor = {
              workspaceId,
              contentMode: 'e2ee' as const,
              contentModeVersion: 1 as const,
              activation: 'control-only' as const,
              genesisHash: status.genesisHash,
              cryptoOrgId: status.genesisHash,
            };
            retainEncryptedWorkspaceMode(localStorage, accountId, descriptor);
            let publication = 0;
            let published = status;
            let latestHistory: VerifiedLedgerHistory | undefined;
            const publish = async () => {
              if (!isCurrent()) return;
              const revision = ++publication;
              const exported = await runtime.ledgerView(workspaceId);
              if (!isCurrent() || revision !== publication) return;
              let history: VerifiedLedgerHistory;
              try {
                history = hostLedgerHistory(exported, latestHistory);
                latestHistory = history;
                if (!history.continuityPending)
                  retainObservedLedgerTip(localStorage, accountId, workspaceId, history);
              } catch (error) {
                // Decode/verification errors are not a failed notification channel.
                setState((previous) =>
                  previous.scope !== scope
                    ? previous
                    : {
                        ...previous,
                        loading: false,
                        failure: classifyE2eeControlFailure(error),
                        nativeStatus: undefined,
                      }
                );
                throw error;
              }
              published = exported.status;
              if (!disposed)
                setState({
                  scope,
                  identity,
                  descriptor,
                  history,
                  nativeStatus: exported.status,
                  loading: false,
                  failure: null,
                });
            };
            owner.publish = publish;
            await publish();
            const synchronize = async (
              targetHead?: import('@lody/cloud-api').E2eeWorkspaceLedgerHead
            ) => {
              if (!isCurrent()) return;
              const local = await runtime.status(workspaceId);
              if (!isCurrent()) return;
              if (
                targetHead &&
                local.genesisHash === targetHead.genesisHash &&
                (local.length > targetHead.checkpoint.length ||
                  (local.length === targetHead.checkpoint.length &&
                    local.headHash === targetHead.checkpoint.headHash))
              ) {
                if (
                  published.genesisHash !== local.genesisHash ||
                  published.length !== local.length ||
                  published.headHash !== local.headHash
                )
                  await publish();
                return;
              }
              let page = await port.history({
                workspaceId,
                ...(local.position ? { after: local.position } : {}),
              });
              for (;;) {
                if (!isCurrent()) return;
                const next = await runtime.ingestLedgerRecords(workspaceId, page);
                if (!isCurrent()) return;
                if (page.nextCursor === null || next.upgradeRequiredAt !== undefined) {
                  await publish();
                  return;
                }
                page = await port.history({
                  workspaceId,
                  cursor: page.nextCursor,
                  checkpoint: page.checkpoint,
                });
              }
            };
            // A live ledgerHead subscription covers newer heads when the pin already matches.
            const skipInitialSync =
              Boolean(port.subscribeLedgerHead) && pin === status.genesisHash && status.length > 0;
            if (!skipInitialSync) {
              // A saved local view is visible before the first network request.
              try {
                const remote = await port.describe({ workspaceId });
                if (disposed) return;
                if (
                  !('contentMode' in remote) ||
                  remote.contentMode !== 'e2ee' ||
                  remote.genesisHash !== status.genesisHash
                )
                  throw new Error('e2ee_genesis_conflict');
                retainEncryptedWorkspaceMode(localStorage, accountId, remote);
                await synchronize();
              } catch (error) {
                // The account-facing directory/history can only report a generic
                // denial. Native refresh checks the retained device credential;
                // only its exact whole-member result authorizes local erasure.
                if (!disposed) {
                  try {
                    await runtime.refresh(workspaceId, { keyMode: 'none' });
                  } catch (checked) {
                    if (e2eeAccessLoss(checked)) throw checked;
                  }
                }
                if (classifyE2eeControlFailure(error).kind !== 'network') throw error;
                // A disconnected refresh does not invalidate a verified local view.
                // Reconnection or the existing Refresh action retries the same suffix.
                if (!disposed)
                  setState((previous) =>
                    previous.scope === scope ? { ...previous, offline: true } : previous
                  );
              }
            }
            // The first subscription value closes the gap after initial catch-up.
            // Only original, verified history advances the local checkpoint.
            let running = false;
            let pending: import('@lody/cloud-api').E2eeWorkspaceLedgerHead | null = null;
            const subscriptionFailed = () => {
              if (isCurrent()) console.warn('E2EE ledger live updates unavailable');
            };
            if (isCurrent() && port.subscribeLedgerHead) {
              try {
                unsubscribeLedger = port.subscribeLedgerHead(
                  { workspaceId },
                  (head) => {
                    if (
                      !isCurrent() ||
                      head.workspaceId !== workspaceId ||
                      (head.genesisHash === published.genesisHash &&
                        head.checkpoint.length === published.length &&
                        head.checkpoint.headHash === published.headHash)
                    )
                      return;
                    pending = head;
                    if (running) return;
                    running = true;
                    void (async () => {
                      try {
                        while (pending && isCurrent()) {
                          const target = pending;
                          pending = null;
                          await synchronize(target);
                          if (isCurrent()) setDirectoryRevision((value) => value + 1);
                        }
                      } catch (error) {
                        if (!isCurrent()) return;
                        const failure = classifyE2eeControlFailure(error);
                        setState((previous) =>
                          previous.scope !== scope
                            ? previous
                            : failure.kind === 'network'
                              ? { ...previous, offline: true }
                              : { ...previous, failure, nativeStatus: undefined }
                        );
                      } finally {
                        running = false;
                      }
                    })();
                  },
                  subscriptionFailed
                );
              } catch {
                subscriptionFailed();
              }
            }
            return;
          }
        }
        // A retained creator pin needs remote continuity before pairing. Wait only
        // here, without restarting the native reader or replaying a rejected RPC.
        const creator =
          nativeFailure?.code === 'missing-binding' && readerGenesis && initialAuth !== null;
        let sessionId = initialAuth?.authSessionId;
        const authState = () => {
          const { auth, session } = liveAuth.current;
          if (
            !isCurrent() ||
            !auth ||
            auth.confirmedUnauthenticated ||
            (sessionId && auth.authSessionId && sessionId !== auth.authSessionId)
          )
            return 'failed';
          sessionId ??= auth.authSessionId;
          if (auth.isAuthenticated && session.status === 'authenticated')
            return session.user.id === accountId ? 'ready' : 'failed';
          if (
            auth.isLoading ||
            auth.isRecovering ||
            (auth.isAuthenticated && session.status === 'loading')
          )
            return 'pending';
          return 'failed';
        };
        const waitForAuth = () => {
          const state = authState();
          if (state === 'ready') return;
          if (state === 'failed') throw new E2eeAccountUnavailableError();
          return new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => finish(false), E2EE_WORKSPACE_ACTION_TIMEOUT_MS);
            const finish = (ready: boolean) => {
              clearTimeout(timer);
              owner.authChanged = undefined;
              if (ready) resolve();
              else reject(new E2eeAccountUnavailableError());
            };
            owner.authChanged = () => {
              const next = authState();
              if (next !== 'pending') finish(next === 'ready');
            };
          });
        };
        if (creator) await waitForAuth();
        if (!isCurrent()) return;
        const descriptor = await port.describe({ workspaceId });
        if (creator) await waitForAuth();
        if (!isCurrent()) return;
        if (
          descriptor.workspaceId !== workspaceId ||
          !('contentMode' in descriptor) ||
          descriptor.contentMode !== 'e2ee' ||
          descriptor.contentModeVersion !== 1
        )
          throw new Error('Not an encrypted workspace');
        retainEncryptedWorkspaceMode(localStorage, accountId, descriptor);
        let history: VerifiedLedgerHistory | null = null;
        // The full-screen approval page has no Load more action. A previous engine
        // may have observed a checkpoint beyond the first page of this ledger.
        do {
          const page = await port.history({
            workspaceId,
            ...(history && {
              cursor: history.page.nextCursor!,
              checkpoint: history.page.checkpoint,
            }),
          });
          if (creator) await waitForAuth();
          if (!isCurrent()) return;
          history = appendLedgerHistory(history, page, {
            workspaceId,
            genesisHash: descriptor.genesisHash,
            localPin: readE2eeGenesisPin(localStorage, accountId, workspaceId),
            observed: readObservedLedgerTip(localStorage, accountId, workspaceId),
          });
        } while (
          nativeFailure?.code === 'missing-binding' &&
          history.locallyPinned &&
          history.continuityPending &&
          history.upgradeRequiredAt === undefined &&
          history.page.nextCursor !== null
        );
        history.continuityPending = !retainObservedLedgerTip(
          localStorage,
          accountId,
          workspaceId,
          history
        );
        revokedRetry.current = null;
        setState({
          scope,
          identity,
          descriptor,
          history,
          loading: false,
          failure: nativeFailure?.kind === 'approval-required' ? nativeFailure : null,
          custodyFailure: nativeFailure?.kind === 'local-identity' ? nativeFailure.code : undefined,
        });
      } catch (error) {
        if (!disposed && e2eeAccessLoss(error)) {
          try {
            if (cleanup) retainEncryptedWorkspaceCleanup(cleanup);
          } catch {
            /* Native receipt still retries local cleanup on the next open. */
          }
          try {
            // Unmount joins this same retirement instead of releasing the reader again.
            if (hostOpened) await closeHost();
          } catch (closeError) {
            // The retained retirement keeps the full reader owner and never erases
            // borrowed stores before the actual host close can finish.
            setState((previous) =>
              previous.scope === scope
                ? { ...previous, loading: false, failure: classifyE2eeControlFailure(closeError) }
                : previous
            );
            return;
          }
          if (cleanup) await resumeEncryptedWorkspaceCleanup(cleanup, true).catch(() => undefined);
          // A revoked device keeps its membership: reopen without this identity,
          // which lands in the existing re-pairing guidance instead of removal.
          if (!isE2eeMemberRemoved(error)) {
            if (disposed) return;
            if (revokedRetry.current !== identity) {
              revokedRetry.current = identity;
              setGeneration((value) => value + 1);
              return;
            }
            // A host that keeps refusing the revoked identity stops here and offers
            // re-pairing instead of reopening in a loop.
            setState((previous) =>
              previous.scope === scope
                ? {
                    ...previous,
                    history: null,
                    loading: false,
                    failure: { kind: 'approval-required', code: 'device-revoked' },
                  }
                : previous
            );
            return;
          }
          if (!disposed)
            setState((previous) =>
              previous.scope === scope
                ? { ...previous, history: null, loading: false, failure: null, removed: true }
                : previous
            );
          return;
        }
        let failure = classifyE2eeControlFailure(error);
        // Pairing waits for the connection by itself; without this history it loses nothing.
        if (pairsMeanwhile && nativeFailure && failure.kind === 'network') failure = nativeFailure;
        if (!disposed)
          setState((previous) =>
            previous.scope === scope ? { ...previous, loading: false, failure } : previous
          );
      }
    })();
    return () => {
      disposed = true;
      owner.authChanged?.();
      try {
        unsubscribeLedger?.();
      } catch {
        console.warn('E2EE ledger subscription cleanup incomplete');
      }
      if (hostAccessStarted) void closeHost().catch(reportClose);
      if (readOwner.current === owner) readOwner.current = null;
    };
  }, [scope, identity, port, workspaceId, accountId]);
  // Directory availability never delays or invalidates verified ledger history.
  const [directory, setDirectory] = useState<{
    scope: string;
    profiles: ReadonlyMap<string, E2eeMemberProfile>;
  } | null>(null);
  const authenticated = session.status === 'authenticated' && session.user.id === accountId;
  useEffect(() => {
    let disposed = false;
    setDirectory(null);
    if (!authenticated || !port?.memberProfiles) return undefined;
    void port.memberProfiles({ workspaceId }).then(
      (result) => {
        if (disposed || result.workspaceId !== workspaceId) return;
        const profiles = new Map<string, E2eeMemberProfile>();
        for (const profile of result.profiles) {
          if (typeof profile.name === 'string' && profile.name.trim() !== '')
            profiles.set(profile.cryptoUserId, { name: profile.name, image: profile.image });
        }
        setDirectory({ scope, profiles });
      },
      () => {
        // Labels are optional. Failed directory reads leave verified IDs/ordinals visible.
      }
    );
    return () => {
      disposed = true;
    };
  }, [scope, authenticated, port, workspaceId, directoryRevision]);
  const current = state.identity === identity ? state : null;
  const settledRead = Boolean(current && current.scope === scope && !current.loading);
  // Reading again, as when the connection comes back, must not start over the step someone
  // is in the middle of: until it is done, the last finished read decides what shows.
  const [finishedRead, setFinishedRead] = useState<typeof current>(null);
  if (settledRead && finishedRead !== current) setFinishedRead(current);
  const lastRead = finishedRead?.identity === identity ? finishedRead : null;
  const currentHistory = current?.history ?? null;
  const displayedHistory = useMemo(
    () =>
      currentHistory
        ? mergeAuditedLedgerHistory(
            currentHistory,
            audited?.identity === identity ? audited.history : null
          )
        : null,
    [currentHistory, audited, identity]
  );
  const listedWorkspace =
    workspaces.status === 'ready'
      ? workspaces.workspaces.find((workspace) => workspace.id === workspaceId)
      : undefined;
  const workspaceSlug = listedWorkspace?.slug;
  const authorizedPersonal = Boolean(
    current?.scope === scope &&
    !current.failure &&
    current.nativeStatus?.workspaceId === workspaceId &&
    current.nativeStatus.deviceKind === 'personal'
  );
  const canOpen = Boolean(workspaceSlug && authorizedPersonal && !current?.loading);
  const workspaceRetryScope = useRef<string | null>(null);
  useEffect(() => {
    if (
      presentation !== 'page' ||
      !authorizedPersonal ||
      workspaceSlug ||
      workspaces.status === 'loading'
    )
      return;
    const retryKey = `${scope}:${workspaces.status}`;
    if (workspaceRetryScope.current === retryKey) return;
    workspaceRetryScope.current = retryKey;
    void platform.workspaces?.retry?.();
  }, [
    authorizedPersonal,
    platform.workspaces,
    presentation,
    scope,
    workspaceSlug,
    workspaces.status,
  ]);
  const admitCurrentWorkspace = (slug: string) => {
    const ticket =
      accountId &&
      mintAdmittedWorkspaceTicket({
        accountId,
        slug,
        workspaceId: workspaceId as WorkspaceId,
        hasDeviceCredential: Boolean(current?.nativeStatus?.hasDeviceCredential),
        hasCurrentKey: Boolean(current?.nativeStatus?.hasCurrentKey),
      });
    if (ticket) {
      clearWorkspace(ticket);
    }
    setRuntimeInitializing(true);
  };
  const openCurrentWorkspace = () => {
    // Navigation is only an entry point. RuntimeProvider reopens this
    // approved identity and acquires purpose-bound grants before content.
    if (scopeRef.current !== scope || !readOwner.current || !workspaceSlug) return;
    admitCurrentWorkspace(workspaceSlug);
    void navigate({
      to: '/$workspaceName/chat',
      params: { workspaceName: workspaceSlug },
    });
  };
  const others =
    workspaces.status === 'ready'
      ? workspaces.workspaces.filter(
          ({ id, slug }) => id !== workspaceId && slug && isNavigableWorkspaceSlug(slug)
        )
      : [];
  const opensHere = others.filter(
    ({ id }) => !unopened.some((workspace) => workspace.workspaceId === id)
  );
  const backToWorkspaces = () => {
    // Prefer an ordinary workspace; if this account only has encrypted workspaces,
    // return to this authorized workspace or another navigable workspace instead of
    // kicking the user to workspace creation.
    const ordinarySlug = getPreferredOrdinaryWorkspaceSlug(
      workspaces.status === 'ready'
        ? others.find((item) => item.id === workspaces.activeWorkspaceId)
        : null,
      others,
      readPreferredWorkspaceSlug()
    );
    if (ordinarySlug) {
      void navigate({ to: '/$workspaceName/chat', params: { workspaceName: ordinarySlug } });
      return;
    }
    if (authorizedPersonal && workspaceSlug) {
      openCurrentWorkspace();
      return;
    }
    const otherSlug = (opensHere[0] ?? others[0])?.slug;
    void navigate(
      otherSlug
        ? { to: '/$workspaceName/chat', params: { workspaceName: otherSlug } }
        : { to: '/workspace/create', search: { allowExisting: true } }
    );
  };
  /** The way out of a page that waits for another device. A workspace that does not open here
   * either would only lead to a page like this one, and from there back again. */
  const leave = opensHere.length > 0 ? backToWorkspaces : undefined;
  const openOtherWorkspace = (id: string) => {
    const slug =
      workspaces.status === 'ready' && workspaces.workspaces.find((item) => item.id === id)?.slug;
    void navigate(
      slug && isNavigableWorkspaceSlug(slug)
        ? { to: '/$workspaceName/chat', params: { workspaceName: slug } }
        : { to: '/workspace/e2ee/$workspaceId', params: { workspaceId: id } }
    );
  };
  const loadMore = async () => {
    const owner = readOwner.current;
    if (
      !owner ||
      !port ||
      !accountId ||
      !current?.history?.page.nextCursor ||
      current.history.upgradeRequiredAt !== undefined ||
      !current.descriptor ||
      current.loading ||
      current.scope !== scope
    )
      return;
    const previous = current.history;
    setState({ ...current, loading: true, failure: null });
    try {
      const page = await port.history({
        workspaceId,
        cursor: previous.page.nextCursor!,
        checkpoint: previous.page.checkpoint,
      });
      if (scopeRef.current !== scope || readOwner.current !== owner) return;
      const history = appendLedgerHistory(previous, page, {
        workspaceId,
        genesisHash: current.descriptor.genesisHash,
        localPin: readE2eeGenesisPin(localStorage, accountId, workspaceId),
        observed: readObservedLedgerTip(localStorage, accountId, workspaceId),
      });
      history.continuityPending = !retainObservedLedgerTip(
        localStorage,
        accountId,
        workspaceId,
        history
      );
      setState({ ...current, history, loading: false, failure: null });
    } catch (error) {
      if (scopeRef.current === scope && readOwner.current === owner)
        setState({ ...current, loading: false, failure: classifyE2eeControlFailure(error) });
    }
  };
  const refresh = () => setGeneration((value) => value + 1);
  // Account-wide pairing advances by itself: once this device joined, it opens the
  // workspace when its credential and the current epoch key are installed. The host
  // records a join even when its best-effort key round failed, so a join without the
  // key asks the host to receive keys once.
  const [, rerender] = useReducer((value: number) => value + 1, 0);
  const observedKeyRequest = useRef<Promise<boolean> | null>(null);
  const observeKeyRequest = (request: Promise<boolean>) => {
    if (observedKeyRequest.current === request) return;
    observedKeyRequest.current = request;
    void request.then((installed) => {
      if (observedKeyRequest.current !== request) return;
      if (installed) refresh();
      else rerender();
    });
  };
  const requestAccountPairingKey = (join: AccountPairingJoin) => {
    const runtime = port?.runtime;
    if (!runtime) return;
    join.cancel?.();
    let cancelled = false;
    let stopSleep: (() => void) | undefined;
    join.cancel = () => {
      cancelled = true;
      stopSleep?.();
    };
    const wait = (ms: number) =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          stopSleep = undefined;
          resolve();
        }, ms);
        stopSleep = () => {
          clearTimeout(timer);
          stopSleep = undefined;
          resolve();
        };
      });
    join.failed = false;
    join.request = (async () => {
      for (const delay of [0, ...ACCOUNT_PAIRING_KEY_RETRY_MS]) {
        if (delay) await wait(delay);
        if (cancelled || accountPairingJoins.get(identity) !== join) return false;
        try {
          const next = await runtime.refresh(workspaceId, {
            keyMode: 'receive',
          });
          if (next?.hasCurrentKey) return true;
        } catch (error: unknown) {
          if (cancelled) return false;
          const failure = classifyE2eeControlFailure(error);
          console.error('E2EE account pairing key request failed', failure.kind, failure.code);
          // Reader handoff, custody contention and transport failures can recover.
          // Identity/authority failures still require their existing recovery path.
          if (failure.kind !== 'network' && failure.kind !== 'server') break;
        }
      }
      if (!cancelled && accountPairingJoins.get(identity) === join) join.failed = true;
      return false;
    })();
    observeKeyRequest(join.request);
  };
  const onAccountPairingJoined = (restored?: AccountPairingJoin['restored']) => {
    const join = accountPairingJoins.get(identity) ?? {};
    if (restored) join.restored = restored;
    accountPairingJoins.set(identity, join);
    refresh();
  };
  const openBrowserRecovery = useBrowserRecovery(port?.runtime, workspaceId, () =>
    onAccountPairingJoined('chat')
  );
  const retryAccountPairingKey = () => {
    const join = accountPairingJoins.get(identity);
    // Without the credential no key can come yet, so a new read is all there is to try.
    if (!join || !joinedCredential) return refresh();
    requestAccountPairingKey(join);
    rerender();
  };
  const joinedCredential = canOpen && current?.nativeStatus?.hasDeviceCredential === true;
  const joinedKey = joinedCredential && current?.nativeStatus?.hasCurrentKey === true;
  const accountPairingKeyFailed =
    joinedCredential && !joinedKey && accountPairingJoins.get(identity)?.failed === true;
  const signedOut = session.status === 'unauthenticated' && !session.uncertain;
  useEffect(() => {
    const nextAccount = signedOut ? null : accountId;
    if (accountPairingAccount === nextAccount) return;
    accountPairingAccount = nextAccount;
    for (const join of accountPairingJoins.values()) join.cancel?.();
    accountPairingJoins.clear();
  }, [accountId, signedOut]);
  // A workspace that works is managed in Settings. Decided once, on the first settled
  // read: access that arrives while the person is here only offers to open it. It runs
  // before the pairing effect below, which clears a finished join and opens the chat.
  const entryDecided = useRef<string | null>(null);
  // The runtime opens a workspace with any retained key, so one still waiting for the
  // newest key is managed in Settings too.
  const works = Boolean(
    authorizedPersonal &&
    current?.nativeStatus?.hasDeviceCredential &&
    (current.nativeStatus.hasCurrentKey || current.nativeStatus.writeEpoch != null)
  );
  useEffect(() => {
    if (presentation !== 'page' || !settledRead || entryDecided.current === identity) return;
    if (works && !workspaceSlug && workspaces.status === 'loading') return;
    entryDecided.current = identity;
    if (blocked || !works || !workspaceSlug || accountPairingJoins.has(identity)) return;
    admitCurrentWorkspace(workspaceSlug);
    const params = { workspaceName: workspaceSlug };
    if (initialTab === 'members')
      void navigate({ to: '/$workspaceName/settings/people', params, replace: true });
    else
      void navigate({
        to: '/$workspaceName/settings/encryption',
        params,
        search:
          initialTab === undefined || initialTab === 'overview' ? {} : { section: initialTab },
        replace: true,
      });
  }, [
    blocked,
    identity,
    initialTab,
    navigate,
    presentation,
    settledRead,
    works,
    workspaceSlug,
    workspaces.status,
  ]);
  const refusal = settledRead ? current?.failure : undefined;
  const access = joinedCredential
    ? 'open'
    : refusal?.kind === 'approval-required'
      ? refusal.code.includes('revoked')
        ? 'refused'
        : 'missing'
      : undefined;
  // Menus and Home name the workspaces that still wait for this device.
  useEffect(() => {
    if (accountId && access) setE2eeWorkspaceAccess(accountId, workspaceId, access);
  }, [access, accountId, workspaceId]);
  const phone = useIsHandheldScanner();
  const listed = useNameList();
  /** Another device let this one in: says so, with everything that device ticked. */
  const announceOpened = async () => {
    const request = await port?.runtime?.accountPairingRequest?.().catch(() => null);
    const joined = request?.workspaces.filter((item) => item.state === 'joined') ?? [];
    const opened = joined.some((item) => item.workspaceId === workspaceId)
      ? joined
      : [{ name: listedWorkspace?.name || t('e2ee.join.unnamedFirst') }];
    toast.success(
      t('e2ee.openHere.opened.computer', { count: opened.length, workspaces: listed(opened) }),
      { duration: OPENED_TOAST_MS }
    );
  };
  useEffect(() => {
    const join = accountPairingJoins.get(identity);
    if (!join || !joinedCredential || !workspaceSlug) return;
    // Whoever restored it opens it with the keys it has; an older one shows older work.
    if (joinedKey || (join.restored && works)) {
      join.cancel?.();
      accountPairingJoins.delete(identity);
      if (accountId) recordE2eeArrival(localStorage, accountId, workspaceId, 'linked');
      if (presentation !== 'page') return;
      admitCurrentWorkspace(workspaceSlug);
      const params = { workspaceName: workspaceSlug };
      if (join.restored === 'devices')
        void navigate({
          to: '/$workspaceName/settings/encryption',
          params,
          search: { section: 'devices' },
        });
      else void navigate({ to: '/$workspaceName/chat', params });
      // On a phone the toast covers what Home shows first, and Home says as much.
      if (!join.restored && !phone) void announceOpened();
      return;
    }
    if (!join.request) requestAccountPairingKey(join);
    else observeKeyRequest(join.request);
  }, [
    accountId,
    clearWorkspace,
    identity,
    joinedCredential,
    joinedKey,
    workspaceSlug,
    navigate,
    port,
    presentation,
    setRuntimeInitializing,
    works,
    workspaceId,
  ]);
  const manageMember = async (work?: () => Promise<void>) => {
    const owner = readOwner.current;
    if (!owner?.publish || scopeRef.current !== scope) throw new Error('e2ee_not_open');
    await work?.();
    // Home, behind Settings, tells from the same ledger what is still open.
    if (accountId) notifyE2eeLedgerChanged(accountId, workspaceId);
    if (scopeRef.current !== scope || readOwner.current !== owner) return;
    // A management result already advanced the native ledger. Read and verify it
    // on this reader; rebuilding the effect creates an unnecessary no-reader gap.
    setState((previous) => ({ ...previous, loading: true, failure: null }));
    try {
      await owner.publish();
    } catch (error) {
      if (scopeRef.current === scope && readOwner.current === owner)
        setState((previous) => ({
          ...previous,
          loading: false,
          failure: classifyE2eeControlFailure(error),
          nativeStatus: undefined,
        }));
      // A read failure after commit cannot prove the action was refused.
      if (work) throw new Error('e2ee_management_refresh_unconfirmed', { cause: error });
      throw error;
    }
  };
  const diagnostics = () => {
    let localPin: string | null = null;
    let observed: { length: number; headHash: string } | null = null;
    // Diagnostics must still work when the evidence itself is unreadable.
    try {
      localPin = accountId ? readE2eeGenesisPin(localStorage, accountId, workspaceId) : null;
    } catch {
      localPin = 'unreadable';
    }
    try {
      observed = accountId ? readObservedLedgerTip(localStorage, accountId, workspaceId) : null;
    } catch {
      observed = null;
    }
    return e2eeControlDiagnostics({
      workspaceId,
      genesisHash: current?.descriptor?.genesisHash,
      localPin,
      observed,
      history: current?.history ?? null,
      failure: current?.failure ?? null,
    });
  };
  if (current?.removed && presentation !== 'page')
    return (
      <Alert.Root tone="danger" data-testid="e2ee-member-removed">
        <Alert.Title>{t('e2ee.members.removedTitle')}</Alert.Title>
        <Alert.Description>
          {t('e2ee.members.removed', {
            workspace: listedWorkspace?.name || t('e2ee.join.unnamed'),
          })}
        </Alert.Description>
      </Alert.Root>
    );
  if (current?.removed)
    return (
      <RouteMessage
        gate={null}
        testId="e2ee-member-removed"
        title={t('e2ee.members.removedTitle')}
        description={t('e2ee.members.removed', {
          workspace: listedWorkspace?.name || t('e2ee.join.unnamed'),
        })}
        actionLabel={t('e2ee.lostAccess.back')}
        onRetry={backToWorkspaces}
      />
    );
  const runtime = port?.runtime;
  const lostAccess: Omit<E2eeLostAccessProps, 'workspaceId'> = {
    workspaceName: listedWorkspace?.name,
    // Only a hint for which path to offer; the server checks it on submit.
    accountRole: listedWorkspace?.role,
    me: authenticated ? session.user : undefined,
    // A browser whose host opens recovery in a window of its own uses that one.
    recovery:
      recoveryPort && !runtime?.openBrowserRecovery
        ? {
            passkeyAvailable: ownBackup?.passkeyAvailable === true,
            plan: ownBackup?.plan,
            restore: recoveryPort.restore,
            onRecovered: (open) => onAccountPairingJoined(open ?? 'chat'),
            onCheck: () => onAccountPairingJoined('chat'),
            checking: current?.loading,
          }
        : undefined,
    removal: workspaceRemoval,
    onBackToWorkspaces: leave,
    onOpenWorkspace: openOtherWorkspace,
    onCreateWorkspace: () =>
      void navigate({
        to: '/workspace/create',
        search: { allowExisting: true, fromRecovery: workspaceId },
      }),
    onRemoved: backToWorkspaces,
  };
  // A signed-in device without an approved identity here sees the next step first;
  // the ledger, diagnostics and failures stay one click away in the full page.
  const revoked = lastRead?.failure?.code === 'device-revoked';
  const awaitingApproval = Boolean(
    presentation === 'page' &&
    runtime &&
    accountId &&
    lastRead &&
    // Only "this device needs approval" (new, lost or revoked identity); every other
    // failure keeps the full page with its repair actions.
    (!lastRead.failure || lastRead.failure.kind === 'approval-required') &&
    !lastRead.custodyFailure &&
    // A creation pin identifies the ledger, not a device binding in the new engine.
    // Keep the early unpinned path separate: pinned creators must verify continuity first.
    ((!lastRead.history?.locallyPinned && lastRead.nativeStatus?.deviceKind !== 'personal') ||
      (authenticated &&
        lastRead.failure?.code === 'missing-binding' &&
        lastRead.history?.locallyPinned &&
        !lastRead.history.continuityPending &&
        lastRead.history.upgradeRequiredAt === undefined &&
        runtime.startAutomaticPairing) ||
      revoked)
  );
  if (presentation === 'page' && !showDetails && runtime && accountId) {
    // Let in, it stays until the workspace opens.
    const joining =
      accountPairingJoins.has(identity) && !current?.failure && !current?.custodyFailure;
    // An invitation never leads back a device that was let in and then revoked.
    const invited = revoked || joining ? undefined : workspaceId;
    if (runtime.startAutomaticPairing && (awaitingApproval || joining))
      return (
        <E2eeFinishJoining key={identity} workspaceId={invited}>
          <E2eeAutomaticPairingPage
            // A revocation found after this page joined (by scan or automatically) starts
            // it over, so no local "joined" outlives the loss.
            key={revoked ? `${identity}:revoked` : identity}
            runtime={runtime}
            workspaceId={workspaceId}
            onJoined={onAccountPairingJoined}
            keyFailure={accountPairingKeyFailed}
            onRetryKeys={retryAccountPairingKey}
            onBack={leave}
            lostAccess={lostAccess}
            startInRecovery={initialTab === 'recovery'}
            // It leads to the sign-in page.
            onSwitchAccount={() => void platform.identity.signOut()}
          />
        </E2eeFinishJoining>
      );
    // This host can approve other devices, but not ask to be let in.
    if (awaitingApproval)
      return (
        <E2eeFinishJoining key={identity} workspaceId={invited}>
          <E2eeDeviceApprovalGuide
            workspaceName={listedWorkspace?.name}
            lostAccess={{ ...lostAccess, workspaceId, onBrowserRecovery: openBrowserRecovery }}
            startInRecovery={initialTab === 'recovery'}
            reason={revoked ? 'revoked' : 'new'}
            // A browser is often shared or public.
            asksFirst={!isElectronRenderer() && !isNativeAppShell()}
            refreshing={current?.loading}
            onRefresh={refresh}
            onShowDetails={() => setShowDetails(true)}
            onBack={leave}
          />
        </E2eeFinishJoining>
      );
  }
  const notices = (
    <>
      {current?.offline && (
        <p role="status" {...stylex.props(themeStyles.hint)}>
          {t('sessions.offline')}
        </p>
      )}
      {accountPairingKeyFailed && <E2eeAccountPairingKeyRetry onRetry={retryAccountPairingKey} />}
      {port?.runtime &&
        (current?.custodyFailure || current?.failure?.kind === 'local-identity') && (
          <E2eeIdentityRecovery
            key={scope}
            layout="region"
            workspaceId={workspaceId}
            runtime={port.runtime}
            error={current.custodyFailure ?? current.failure?.code ?? ''}
            onReset={refresh}
          />
        )}
    </>
  );
  const loadFullHistory =
    port &&
    currentHistory?.locallyPinned &&
    displayedHistory &&
    displayedHistory.records.length < displayedHistory.view.length
      ? () => {
          if (fullHistoryAbort.current) return;
          const controller = new AbortController();
          fullHistoryAbort.current = controller;
          const targetIdentity = identity;
          const targetHistory = currentHistory;
          setFullHistoryLoad({ identity: targetIdentity, loading: true, error: null });
          void (async () => {
            try {
              const result = await auditLedgerHistory({
                workspaceId,
                genesisHash: bytesToHex(targetHistory.view.genesis.toBytes()),
                expected: {
                  length: targetHistory.view.length,
                  headHash: bytesToHex(targetHistory.view.head.toBytes()),
                  stateDigest: bytesToHex(
                    Result.getOrThrow(ledgerStateDigest(targetHistory.view)).toBytes()
                  ),
                },
                read: port.history,
                signal: controller.signal,
                progress: () => {},
              });
              if (!controller.signal.aborted) {
                setAudited({ identity: targetIdentity, history: result.history });
                setFullHistoryLoad({ identity: targetIdentity, loading: false, error: null });
              }
            } catch {
              if (!controller.signal.aborted) {
                setFullHistoryLoad({
                  identity: targetIdentity,
                  loading: false,
                  error: t('e2ee.control.loadFullHistoryFailed'),
                });
              }
            } finally {
              if (fullHistoryAbort.current === controller) fullHistoryAbort.current = null;
            }
          })();
        }
      : undefined;
  return (
    <E2eeWorkspaceControlPage
      // Open disclosures belong to one workspace.
      key={identity}
      notices={notices}
      memberManagement={
        current?.scope === scope &&
        !current.failure &&
        current.nativeStatus?.deviceKind === 'personal' &&
        current.nativeStatus.hasDeviceCredential === true &&
        (current.nativeStatus.memberRole === 'owner' ||
          current.nativeStatus.memberRole === 'admin') &&
        port?.runtime?.removeMember &&
        port.runtime.setMemberRole
          ? {
              actorRole: current.nativeStatus.memberRole,
              remove: (membershipId) =>
                manageMember(() => port.runtime!.removeMember!(workspaceId, membershipId)),
              setRole: (membershipId, role) =>
                manageMember(() => port.runtime!.setMemberRole!(workspaceId, membershipId, role)),
              ...(port.runtime.transferOwnership
                ? {
                    transfer: (membershipId: string) =>
                      manageMember(() =>
                        port.runtime!.transferOwnership!(workspaceId, membershipId)
                      ),
                  }
                : {}),
              ...(port.runtime.updateKeys
                ? { rotate: () => manageMember(() => port.runtime!.updateKeys!(workspaceId)) }
                : {}),
              ...(port.runtime.ownerRemovalRotatesKey && current.nativeStatus.memberRole === 'owner'
                ? { removalRotatesKey: true }
                : {}),
            }
          : undefined
      }
      accountId={accountId}
      workspaceId={workspaceId}
      workspaceName={listedWorkspace?.name}
      presentation={presentation}
      {...(initialTab ? { initialSection: initialTab } : {})}
      openSection={
        openSection ??
        ((tab) => (tab === 'devices' && awaitingApproval ? () => setShowDetails(false) : undefined))
      }
      membersFallback={membersFallback}
      {...(onCheckForUpdates ? { onCheckForUpdates } : {})}
      memberRole={
        current?.scope === scope && !current.failure ? current.nativeStatus?.memberRole : undefined
      }
      genesisHash={current?.descriptor?.genesisHash}
      history={displayedHistory}
      loading={!current || current.loading || current.scope !== scope}
      failure={current?.failure ?? null}
      unavailable={!port || !accountId}
      memberProfiles={authenticated && directory?.scope === scope ? directory.profiles : undefined}
      deviceNotes={deviceNotes}
      diagnostics={diagnostics}
      onRepairLocal={() => {
        if (!accountId) return;
        repairUnreadableE2eeCaches(localStorage, accountId);
        refresh();
      }}
      onResetProgress={() => {
        if (!accountId) return;
        resetObservedLedgerProgress(localStorage, accountId, workspaceId);
        refresh();
      }}
      onLoadMore={() => {
        void loadMore();
      }}
      onLoadFullHistory={loadFullHistory}
      loadingFullHistory={fullHistoryLoad?.identity === identity && fullHistoryLoad.loading}
      fullHistoryError={fullHistoryLoad?.identity === identity ? fullHistoryLoad.error : null}
      onRefresh={refresh}
      onOpen={authorizedPersonal && presentation === 'page' ? openCurrentWorkspace : undefined}
      openDisabled={!workspaceSlug}
      onBack={backToWorkspaces}
    >
      {port?.runtime && accountId && current?.history?.locallyPinned && (
        <E2eeConsoleSection tab="members">
          <E2eeTeamSettingsHost
            key={identity + ':team'}
            runtime={port.runtime}
            workspaceId={workspaceId}
            accountId={accountId}
            ledgerVersion={port.subscribeLedgerHead ? current.nativeStatus?.headHash : undefined}
            {...teamBilling}
            onMembersChanged={async () => {
              await manageMember();
              if (scopeRef.current === scope) setDirectoryRevision((value) => value + 1);
            }}
          />
        </E2eeConsoleSection>
      )}
      {sections}
      {/* After the device list: the list is what the section is for, and a new device
          usually asks for approval on its own. */}
      {port?.runtime && accountId && current?.history?.locallyPinned && (
        <E2eeConsoleSection tab="devices">
          <E2eeAddDeviceCard />
        </E2eeConsoleSection>
      )}
      {DefaultRecoverySection && (
        <E2eeConsoleSection tab="recovery">
          {/* Remount per account: no plan, failure, retry or dialog state crosses accounts. */}
          <RecoverySectionPlacementContext
            value={
              presentation === 'page'
                ? {
                    restoreOnly: true,
                    onRestored: refresh,
                    onOpenWorkspace:
                      authorizedPersonal && workspaceSlug ? openCurrentWorkspace : undefined,
                    onBackToWorkspaces: backToWorkspaces,
                  }
                : { workspaceId, ledgerDevices, onOpenOtherWorkspace }
            }
          >
            <DefaultRecoverySection key={accountId ?? ''} accountId={accountId} />
          </RecoverySectionPlacementContext>
        </E2eeConsoleSection>
      )}
      {runtime?.beginRemoteMachinePairing &&
        current?.history?.locallyPinned &&
        current.scope === scope &&
        !current.failure &&
        current.nativeStatus?.deviceKind === 'personal' &&
        current.nativeStatus.memberRole !== 'guest' && (
          <E2eeConsoleSection tab="devices">
            <E2eeRemoteMachineDisclosure key={identity + ':remote-machine-disclosure'}>
              {(open) => (
                <E2eeRemoteMachinePairing
                  key={identity + ':remote-machine'}
                  workspaceId={workspaceId}
                  runtime={runtime}
                  visible={open}
                />
              )}
            </E2eeRemoteMachineDisclosure>
          </E2eeConsoleSection>
        )}
      {port && current?.history?.locallyPinned && (
        <E2eeConsoleSection tab="security">
          <E2eeLedgerAudit
            key={identity + ':audit'}
            workspaceId={workspaceId}
            history={current.history}
            read={port.history}
            onVerified={(verified) => {
              setAudited({ identity, history: verified });
              setFullHistoryLoad(null);
            }}
          />
        </E2eeConsoleSection>
      )}
    </E2eeWorkspaceControlPage>
  );
}

const themeStyles = stylex.create({
  hint: {
    paddingInline: appSpace[4],
    paddingBlock: appSpace[2],
    fontSize: uiText.subheadlineSize,
    lineHeight: uiText.subheadlineLeading,
    color: uiColors.secondaryLabel,
  },
});
