import {
  leaseMetaPeer,
  rendererMetaPeers,
  destroyWorkspaceRepo,
} from '@lody/shared/meta-peer-lease';
import { createStreamsAttribution } from '@lody/shared/streams-attribution';
import { rendererStreamsHost } from '@/lib/streams-host';
import { streamsSnapshotCodec } from '@lody/shared/streams-snapshot-codec';
import {
  MachineAcpAuthenticateResponseSchema,
  MachineAcpAuthenticationProgressMessageSchema,
  MachineAcpBinaryProgressMessageSchema,
  MachineAcpCapabilitiesRefreshResponseSchema,
} from '@lody/shared';
import { E2eeAcpInteractionParamsSchema } from '@lody/shared/local-machine-rpc';
import { createAcpInteraction } from './acp-interaction-client';
import { createAcpInteractionCrypto } from './acp-interaction-crypto';
import { requireWorkspaceFeature } from '@/lib/workspace-feature';
import {
  requirePlaintextWorkspaceStreamsContent,
  type WorkspaceStreamsContent,
} from '@lody/shared/workspace-streams-content';
import {
  machineSupportsSessionHistoryIncremental,
  machineSupportsSessionHistoryInspection,
  machineSupportsSessionHistoryPatches,
  machineSupportsSessionHistoryProtocol,
  machineSupportsSessionHistorySubscription,
} from '@lody/shared';
import type { AgentConfigId, MachineProviderRateLimitsRefreshResponse } from '@lody/shared';
import { createWorkspacePendingSends } from './workspace-pending-sends';
import { preserveHeldSendTextDrafts } from '../lib/session-text-draft-cache';
import { clearSessionImageCache } from '../lib/session-image-cache';
import { createLoroSyncErrorTools } from '@lody/shared/loro-sync-errors';
import { createSessionSendResources } from '@/lib/session-send-resources';
import { waitForScheduleWriteSync, withScheduleWrite } from './schedule-write-sync';
import type { ScheduleDocStore } from '@/atoms/runtime';
import {
  createLocalWindowBootstrap,
  createSessionSnapshotLoader,
  readSessionBootstrapSnapshot,
} from './local-window-bootstrap';
import { jotaiStore } from '@/lib/utils';
import {
  addRpcDeliveredTurn,
  getRpcDeliveredTurnKey,
  rpcDeliveredTurnsAtom,
} from '@/atoms/session-dispatch-delivery';
import { desktopWindowId } from '@/lib/desktop-window';
import { isElectronRenderer } from '@/lib/electron';
import {
  encryptedLocalInstance,
  encryptedLocalNamespace,
  type E2eeLocalDataIdentity,
} from '../lib/e2ee-local-data';
import { navigationSidebarHiddenAtom } from '@/atoms/layout-state';
import {
  E2EE_ACP_INTERACTION_PROTOCOL_VERSION,
  getMachineRoomId,
  type MachineMeta,
  type MachineProtocolCapabilities,
  negotiatedAcpCapabilitiesRefreshForce,
  negotiatedAcpModelOptionsRead,
} from '@lody/shared';
import {
  LoroRepo,
  RepoSyncError,
  RepoTransportError,
  type RepoRoomSubscription,
  type RepoWatchHandle,
} from 'loro-repo';
import {
  isNativeDocId,
  isNativeReplicaDocId,
  isNativeSessionDocId,
  isNativeTodayDocId,
} from '@lody/shared/native-workspace-meta-ipc';
import { createNativeRemoteSessionStore } from './native-remote-session-store';
import {
  createRendererNativeDocs,
  createRendererNativeFlockDocs,
  isRendererNativeRoostSupported,
  markLegacyReplicaUse,
  markLegacyRoostUse,
  replayRendererLegacyBacklog,
  openRendererNativeWorkspaceMeta,
} from './native-workspace-meta';
import {
  createWorkspaceRepoStorage,
  createWorkspaceIncompleteRecoveryStore,
} from './workspace-repo-storage';
import {
  reportWorkspaceCloseFailure,
  type WorkspaceCloseStage,
} from './workspace-close-diagnostics';
import {
  createLoroStreamsWebSocketAuth,
  isLoroStreamsWebSocketEnabled,
  loroStreamsWebSocketAuthPoolKey,
  loroStreamsWebSocketOptions,
  type LoroStreamsWebSocketOptions,
  MACHINE_PROTOCOL_CAPABILITIES,
  machineSupportsProtocolCapability,
} from '@lody/shared';
import type { StreamsTransportAdapter } from 'loro-repo/transport/streams';
import type { PayloadProtectionProvider } from '@loro-dev/streams-crdt';
import { createLoroDocAdapter } from '@loro-dev/streams-crdt/loro';
import { createStreamsCrdt } from '@lody/shared/streams-crdt-factory';
import { recordStreamsHttpFallback } from '@lody/shared/streams-transport-diagnostics';
import type { PlatformSyncMode } from '@lody/platform';
import {
  createBotOwnerProofSigner,
  createLoroStreamsJsonStreamClient,
  LoroStreamsLiveModePolicy,
  LoroStreamsMachineRpcClient,
  LoroStreamsRpcResponseDispatcher,
  LORO_STREAMS_RPC_RETENTION_SECONDS,
  requireRpcSecretPeer,
  type LoroStreamsLiveTransport,
} from '@lody/loro-streams-rpc';
import {
  buildLoroStreamsTokenEndpoint,
  createLoroStreamsTokenProviderLegacy,
  getCodeCollabFileIndexFlockDocId,
  getCodeCollabFileIndexSignalFlockDocId,
  getPreviewCommentRoomId,
  createLoroStreamUrl,
  getLoroMetaStreamId,
  getLoroStreamIdForDocId,
  getLoroStreamsBaseUrl,
  type RoostHistorySyncState,
  getLoroStreamsPresenceBaseUrl,
  getLoroStreamsShardUrls,
  getSessionRoomId,
  getMachineFlockAgentConfigs,
  getMachineFlockDocId,
  resolveSessionHistoryBackendKind,
  isSessionDocRoomId,
  isLoroRepoDocDeleted,
  openSessionArchiveTargetIndex,
  readSessionOperationTargets,
  MACHINE_DOC_PREFIX,
  readMachineFlockRowsFromFlock,
  SESSION_DOC_PREFIX,
  type SessionStatus,
  LORO_STREAMS_BUCKET_ID,
  ClientToServerSchema,
  ServerToClientSchema,
  type ClientToServer,
  type SessionCreateResponse,
  type SessionCancelResponse,
  type SessionChatResponse,
  type SessionId,
  type SessionHistoryBackendKind,
  type MachineId,
  type AgentConfigMeta,
  type MachineStatusResponse,
  type MachinePingResponse,
  type MachineRestartResponse,
  type MachineUpgradeResponse,
  type MachineAcpCapabilitiesRefreshResponse,
  type MachineAcpAuthenticateResponse,
  type MachineAcpAuthenticationProgressMessage,
  type MachineAcpBinaryStatusResponse,
  type MachineAcpBinaryInstallResponse,
  type MachineAcpBinaryProgressMessage,
  DuplicateMachineDetector,
  getServerNow,
  collectOnlineMachineIdsFromPresence,
  base64ToBytes,
  parseLodyPresenceStates,
  LODY_PRESENCE_TTL_MS,
  LODY_MACHINE_MONITOR_STATE_TTL_MS,
  type LodyPresenceStateMap,
  type SyncReason,
  ACP_CAPABILITIES_REFRESH_CLIENT_BACKSTOP_MS,
} from '@lody/shared';
import { getScheduleRoomId } from '@lody/shared';
import { previewVisualCommentDocSchema } from '@lody/shared/preview-comment-schema';
import { scheduleDocSchema } from '@lody/shared/schedule-schema';
import { scheduleDocumentFromMirrorState } from '@lody/shared/schedule-repository';
import { LocalLoroTransportAdapter } from '@lody/shared/local-loro-transport';
import { clientLossEffects } from '@/lib/e2ee-client-loss-effects';
import type { WorkspaceId } from '@lody/shared';
import { withdrawRemoteQueueItem } from './remote-queue-withdraw';
import { createDirectWorkspaceWriter } from './workspace-writer-impl';
import { logTokenProviderEvent } from './loro-streams-token-diagnostics';
import {
  createConversationSession,
  type ConversationSessionDataFactory,
} from '@/lib/conversation-view';
import {
  WorkspaceTargetRouter,
  type WorkspaceTargetPlane,
  type WorkspaceTransportRoom,
  type WorkspaceTransportRoute,
} from './workspace-target-router';
import { mergePresenceSnapshots } from './presence-snapshot-merge';
import { Mirror } from 'loro-mirror';
import { LoroDoc, LoroList, EphemeralStore } from 'loro-crdt';
import {
  WorkspaceRuntime,
  type PreviewVisualCommentDocStore,
  type SessionDocState,
  type SessionDocStore,
} from '@/atoms/runtime';
import type { LodyControlConnectionState } from '@/atoms/control-connection';
import { createManagedStoreCache } from './store-ref-tracker';
import { createTodayPageStoreCache } from './today-page-store-cache';
import { waitForRoomToSync } from './room-sync';
import {
  computeLocalReconnectDelayMs,
  createLocalReconnectLoop,
  type LocalReconnectLoop,
  type LocalReconnectTriggerReason,
} from './local-reconnect-loop';
import { createCloudRoomRecovery } from './cloud-room-recovery';
import { resolveWorkspaceControlConnectionState } from './control-connection-state';
import { createRoomSyncTracker, type RoomSyncTracker } from './room-sync-tracker';
import type { RoomSyncState } from '@/lib/room-sync-state';
import { createRoomSyncRegistry } from './room-sync-registry';
import {
  createBackgroundSyncCoordinator,
  resolveEagerSyncPolicy,
  type BackgroundSyncCoordinator,
  type EagerSyncSurface,
  type SessionActivitySnapshot,
} from './background-sync-coordinator';
import { WorkspacePresenceTransport } from './workspace-presence-transport';
import { WorkspaceMachineMonitorTransport } from './workspace-machine-monitor-transport';
import { WorkspacePromptSuggestions } from './workspace-prompt-suggestions';
import { WorkspaceLocalMachineMonitorTransport } from './workspace-local-machine-monitor-transport';
import { createAppServerEphemeralAdapter } from './app-server-ephemeral-transport';
import { createAppServerPlaintextRpcClient } from './app-server-plaintext-rpc-client';
import { createAppServerEncryptedDispatch } from './app-server-encrypted-dispatch';
import { PROMPT_SUGGESTION_TTL_MS } from '@lody/shared/prompt-suggestions';
import { TargetRoutedMachineMonitor } from './target-routed-machine-monitor';
import { createResilientRemoteCursorStore } from './resilient-remote-cursor-store';
import {
  createWorkspaceStreamsTransport,
  getWorkspaceMetaStreamUrl,
  getWorkspaceDocStreamUrl,
} from './workspace-streams-transport';
import { scheduleAfterStartupNavigationCooldown } from './startup-network-idle';
import { logCodeCollabDebug } from '@/lib/code-collab-debug';
import { readSessionAndMachineMetas, type ReadDocMetaCache } from '@/lib/doc-meta-batch';
import {
  createEagerSyncHighWaterStore,
  type EagerSyncHighWaterCache,
} from '@/lib/eager-sync-high-water-cache';
import { createEagerSyncWorkerClient } from './eager-sync-worker-client';
import { readEagerSyncSnapshot, type EagerSyncSnapshot } from './eager-sync-snapshot-cache';
import { adoptEagerSyncCheckpoint } from './eager-sync-checkpoint';
import { isRemoteCursorDebugEnabled } from '@/lib/remote-cursor-debug';
import { META_REMOTE_CURSOR_BYPASS_STORAGE_KEY_PREFIX } from '@/lib/clear-local-cache';
import { runStartupAcpCapabilitiesRefresh } from './startup-acp-capabilities-refresh';
import {
  getCanonicalWorkspaceTransportProvider,
  isCanonicalUnsupportedError,
  type CanonicalDataWatchHandle,
  type CanonicalMachineFlockRow,
} from './canonical-app-server-registry';
import { createLocalLoroDataPlaneConnection } from './local-loro-data-plane-connection';
import { createWorkspaceMachineRpcFacade } from './workspace-machine-rpc-facade';
import {
  createStreamsCodeCollabV3ReadAdapter,
  issueStreamsRpcIdentity,
  type StreamsReadAccess,
} from './streams-code-collab-v3-adapter';
import { createE2eeCodeCollabV3Adapter } from './e2ee-code-collab-v3-adapter';
import {
  applyRefreshedCapability,
  hasActiveJoinedMachineFlockRoom,
  resyncMachineFlockRows,
  waitForActiveMachineFlockRoomSync,
} from '@/hooks/use-machine-flock-rows';
import { createCodeCollabFileIndexCache } from '@/lib/code-collab-file-index-cache';
import { nativeCodeCollabFileIndexOpener } from '@/lib/code-collab-file-index-native';
import {
  getElectronIpcBridgeOverride,
  getIpcServices,
  onIpcEvent,
  sendLocalSessionControl,
  type LodyIpcInvokeBridge,
} from '@/lib/electron-ipc-client';
import { createRoostHistoryReplica, type RoostHistoryReplica } from '@/lib/roost-history-replica';
import { encryptedRoostReplicaDbName } from '@/lib/roost-replica/db-names';
import { roostReplicaDbName } from '@/lib/roost-replica/storage';
import { requireEncryptedRoostStreamsOwner } from '@/lib/encrypted-roost-streams';
import { createRoostSessionDataFactoryForMachine } from '@/lib/roost-session-bridge';
import {
  createRuntimeSessionStreamGcMetaHooks,
  createWorkspaceSessionStreamGc,
} from './session-stream-gc-wiring';
import type {
  SessionStreamGcRunnerOptions,
  SessionStreamGcScheduler,
} from '@lody/shared/session-stream-gc';

declare global {
  interface Window {
    repo?: LoroRepo;
  }
}

/**
 * Side-effect-only analytics intent emitted by the runtime. The runtime has no
 * PostHog client of its own (it is a non-React module), so it forwards
 * structured events to the React-side RuntimeProvider, which captures them via
 * the PostHog wrappers. Rejected: importing posthog-js here directly — the
 * runtime must stay framework-agnostic and unit-testable without a client.
 */
const { formatLoroSyncError } = createLoroSyncErrorTools({ RepoSyncError, RepoTransportError });
// Reuse module-scoped abort reasons so V8 ErrorStackData on AbortSignal.reason
// cannot retain disposed createWorkspaceRuntime/RuntimeProvider closures.
const RUNTIME_DISPOSED_ERROR = new Error('Runtime disposed');
const RUNTIME_ABORT_REASON = new DOMException('Workspace runtime aborted', 'AbortError');
const AUTH_SUPERSEDED_ABORT_REASON = new DOMException('Authentication superseded', 'AbortError');

export type WorkspaceRuntimeAnalyticsEvent = {
  name: string;
  properties: Record<string, unknown>;
};

export function resolveWorkspaceRuntimeCacheIdentity(
  workspaceId: WorkspaceId,
  windowId: string,
  identity?: E2eeLocalDataIdentity
): {
  namespace: string;
  repoDbName: string;
  remoteCursorDbName: string;
} {
  if (identity && identity.workspaceId !== workspaceId)
    throw new Error('e2ee_local_identity_mismatch');
  const namespace = identity
    ? encryptedLocalNamespace({ ...identity, windowId })
    : windowId
      ? `${workspaceId}:${windowId}`
      : workspaceId;
  return {
    namespace,
    repoDbName: `lody-loro-repo-db-${namespace}`,
    remoteCursorDbName: `lody-loro-stream-cursors-${namespace}`,
  };
}

export type WorkspaceStreamsPlane =
  | { readonly kind: 'local-only' }
  | { readonly kind: 'app-server'; readonly bridge: LodyIpcInvokeBridge }
  | { readonly kind: 'renderer-streams' };

export type ProtectedCodeCollabRole = {
  get(): 'read' | 'write';
  subscribe(listener: () => void): () => void;
};

export type WorkspaceE2eeTransport = {
  supportsDispatch?: boolean;
  /** Whether the actual injected host implements the closed signed RPC ports. */
  supportsRpc?: boolean;
  /** Verified ledger file role; absent means read-only. Never an authorization. */
  codeCollabRole?: ProtectedCodeCollabRole;
  memberRole?: {
    get(): 'owner' | 'admin' | 'member' | 'guest' | null;
    subscribe(listener: () => void): () => void;
  };
  epochReady?: {
    subscribe(listener: () => void): () => void;
  };
  attachmentToken?: () => Promise<string>;
  /** Rejects while the host is halted after `upgrade-required`; checked at every actual send. */
  admitSend?: () => Promise<void>;
  createTokenProvider(signal: AbortSignal): ReturnType<typeof createLoroStreamsTokenProviderLegacy>;
  createRpcTokenProvider(
    signal: AbortSignal
  ): ReturnType<typeof createLoroStreamsTokenProviderLegacy>;
  bucketId(): string | null;
  isMetaGcReady?: () => boolean;
  canAttemptMetaGcRecovery?: () => boolean;
  beginMetaSync?: () => number;
  completeMetaSync?: (startedAtSeq: number) => void;
  onAbort?: (listener: () => void) => () => void;
  contentStreamGcToken?: SessionStreamGcRunnerOptions['fetchEncryptedGcToken'];
  canReadRetainedPrivateHistory?: (sessionId: SessionId) => Promise<boolean>;
  resolveRoost?: (sessionId: SessionId) => PayloadProtectionProvider;
  prepareFeatureRpc?: (
    input: import('@lody/shared/e2ee-rpc').E2eeFeatureInput
  ) => Promise<import('@lody/shared/e2ee-rpc').E2eePreparedDispatch>;
  acceptFeatureRpcResponse?: (
    input: import('@lody/shared/e2ee-rpc').E2eeFeatureInput,
    frame: string
  ) => Promise<import('@lody/shared/local-machine-rpc').LocalMachineRpcResponse | null>;
  prepareDispatch?: (
    machineId: string,
    args: import('@lody/shared/e2ee-rpc').E2eeDispatchInput
  ) => Promise<import('@lody/shared/e2ee-rpc').E2eePreparedDispatch>;
  signScheduleDeclaration?: (
    document: Pick<import('@lody/shared').ScheduleDocument, 'definition' | 'prompt' | 'message'>,
    manualRunKey?: string
  ) => Promise<string>;
  signForkClaimResolution?: (input: {
    readonly targetMachineDeviceIdHex: string;
    readonly conflictSignerDeviceIdHex: string;
    readonly conflictPosition: number;
    readonly localHeadHex: string;
    readonly claimedHeadHex: string;
    readonly requestIdHex?: string;
  }) => Promise<{ readonly envelopeHex: string }>;
  signPermissionResponse?: (
    input: import('@lody/platform').SignPermissionResponseInput
  ) => Promise<string>;
  acceptDispatchResponse?: (
    machineId: string,
    args: import('@lody/shared/e2ee-rpc').E2eeDispatchInput,
    frame: string
  ) => Promise<import('@lody/shared/e2ee-rpc').E2eeDispatchAck>;
  /** Optional iroh route; see `E2eeWorkspaceRuntime.irohReady`/`irohCall`. */
  irohPath?: (machineId: string) => Promise<'direct' | 'relay' | 'none'>;
  irohReady?: (machineId: string) => Promise<boolean>;
  irohCall?: (
    machineId: string,
    envelope: { id: string; frame: string },
    timeoutMs: number
  ) => Promise<string[]>;
};
type RuntimeDeps = {
  /** Explicit opt-in; otherwise use VITE_LORO_STREAMS_WS_ENABLED. */
  streamsWebSocketEnabled?: boolean;
  content: WorkspaceStreamsContent;
  /** Provisional cloud runtimes may read/write locally, but cannot attach a
   * transport or send a body until their immutable mode is authenticated. */
  waitForContentAdmission?: (signal: AbortSignal) => Promise<void>;
  e2ee?: WorkspaceE2eeTransport;
  e2eeLocalIdentity?: E2eeLocalDataIdentity;
  e2eeDeviceId?: string;
  /** Cancels an initialization retired by the provider before publication. */
  signal?: AbortSignal;
  accountId?: string | null;
  /**
   * Used for caching the (slug, id) mapping in localStorage.
   */
  workspaceSlug: string;
  /**
   * Required for IndexedDB name and WebSocket connections.
   * Must be provided at initialization (either from cache or server).
   */
  workspaceId: WorkspaceId;
  apiBaseUrl: string;
  getWorkspaceRole?: () => string | null | undefined;
  streamsReadAccess?: StreamsReadAccess;
  token?: string | null;
  /**
   * Per-room transport policy (specs/platform-providers.md). Defaults to the
   * Electron local-data-plane probe: `dual` when the preload bridge exists,
   * `cloud` otherwise (Web/Mobile). `local` mounts every room on the local
   * plane only and performs zero cloud I/O — open-source platform builds.
   */
  syncMode?: PlatformSyncMode;
  onControlConnectionStateChange?: (state: LodyControlConnectionState) => void;
  onDocMetaPatch?: (roomId: string, patch: unknown) => void;
  onPresenceSnapshot?: (states: LodyPresenceStateMap) => void;
  /** Machine IDs that two running daemons share in this workspace. */
  onDuplicateMachineIds?: (machineIds: ReadonlySet<MachineId>) => void;
  /**
   * Health of the presence transport (RoomSyncState). Lets the UI distinguish
   * "machine offline" from "presence not flowing to this client".
   */
  onPresenceSyncStateChange?: (state: RoomSyncState) => void;
  /**
   * Forward analytics intents (meta-sync outcome, connection-state changes,
   * durable-transport init failures) to the PostHog-aware caller. Optional so
   * the runtime works in tests and contexts without analytics wired.
   */
  onAnalyticsEvent?: (event: WorkspaceRuntimeAnalyticsEvent) => void;
  /**
   * Convex-authoritative machine visibility snapshot. A null snapshot means
   * authorization is not ready, so optional startup capability refresh is skipped.
   */
  getAuthorizedMachineIds?: () => ReadonlySet<MachineId> | null;
  eagerSyncSurface?: EagerSyncSurface;
  /**
   * Window-wide background work: session eager-sync and the startup ACP
   * capability refresh. Off in a single-surface window (the Today window),
   * which syncs only the rooms it shows; another window keeps doing it.
   */
  backgroundWork?: boolean;
  /**
   * The ready doc-meta projection for this runtime's repo. Startup readers use
   * it instead of rescanning the whole meta namespace; absent or not ready, they
   * scan.
   */
  readDocMetaCache?: ReadDocMetaCache;
  /** Optional backend-owned SessionData composition; defaults to Loro. */
  createSessionData?: ConversationSessionDataFactory;
};

type LoroStreamsTokenProviderLegacy = ReturnType<typeof createLoroStreamsTokenProviderLegacy>;
type LoroStreamsJsonStreamClient = ReturnType<typeof createLoroStreamsJsonStreamClient>;
const isDestroyedError = (error: unknown): boolean => {
  return error instanceof Error && error.message === 'Destroyed';
};

/** A web attach whose token generation was torn down while it was in flight. */
class SupersededAttachError extends Error {
  constructor() {
    super('Superseded Loro Streams attach');
    this.name = 'SupersededAttachError';
  }
}

const formatTransportError = (error: unknown): string => {
  const syncError = formatLoroSyncError(error);
  if (syncError) return syncError;
  if (typeof error !== 'object' || error === null) {
    return String(error);
  }

  if ('message' in error && typeof error.message === 'string') {
    return error.message;
  }

  if ('code' in error && typeof error.code === 'string') {
    return error.code;
  }

  return 'unknown_transport_error';
};

const RECONNECTING_STATUS_DISPLAY_DELAY_MS = 1_000;
const META_FIRST_SYNC_TIMEOUT_MS = 120_000;
const DOC_STREAM_CREATE_TIMEOUT_MS = 10_000;
const MACHINE_RPC_TRANSPORT_READY_TIMEOUT_MS = 30_000;
const LOCAL_MACHINE_ID_READY_TIMEOUT_MS = 2_000;
const MACHINE_RESTART_RPC_TIMEOUT_MS = 30_000;
const MACHINE_UPGRADE_RPC_TIMEOUT_MS = 12 * 60_000;
const ACP_CAPABILITIES_STARTUP_MACHINE_CONCURRENCY = 2;
const ACP_CAPABILITIES_STARTUP_NAVIGATION_COOLDOWN_MS = 30_000;

function waitForPromiseOrAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | null> {
  if (signal.aborted) return Promise.resolve(null);

  return new Promise<T | null>((resolve, reject) => {
    let settled = false;
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', handleAbort);
      callback();
    };
    const handleAbort = () => finish(() => resolve(null));
    signal.addEventListener('abort', handleAbort, { once: true });
    if (signal.aborted) {
      handleAbort();
      return;
    }
    void promise.then(
      (value) => finish(() => resolve(value)),
      (error: unknown) => finish(() => reject(error))
    );
  });
}
export {
  computeLocalReconnectDelayMs,
  waitForLocalReconnectDelayEffect,
} from './local-reconnect-loop';

const createTimeoutError = (message: string): Error => {
  const error = new Error(message);
  error.name = 'TimeoutError';
  return error;
};

const isTimeoutError = (error: unknown): boolean =>
  error instanceof Error && error.name === 'TimeoutError';

// Cloud errored-binding rejoin sweep bounds: per rejoin, batch width, and the
// whole sweep. It runs inside the reconnect loop's in-flight guard, so an
// unbounded pass would wedge cloud repair permanently.
const CLOUD_REJOIN_TIMEOUT_MS = 10_000;

const withTimeout = async <TResult>(
  promise: Promise<TResult>,
  timeoutMs: number,
  message: string
): Promise<TResult> => {
  if (timeoutMs <= 0) {
    return await promise;
  }

  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<TResult>((_, reject) => {
        timeoutId = setTimeout(() => {
          reject(createTimeoutError(message));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timeoutId) {
      clearTimeout(timeoutId);
    }
  }
};

const getMetaRemoteCursorBypassStorageKey = (workspaceId: WorkspaceId): string =>
  `${META_REMOTE_CURSOR_BYPASS_STORAGE_KEY_PREFIX}:${workspaceId}`;

const getBrowserLocalStorage = (): Storage | null => {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
};

const isElectronLocalDataPlaneEnabled = (): boolean => {
  if (typeof window === 'undefined') return false;
  if (!window.__LODY_ELECTRON__) return false;
  if (!getIpcServices()) return false;
  if (import.meta.env.VITE_LODY_ELECTRON_LOCAL_DATA_PLANE === '0') return false;
  try {
    return globalThis.localStorage?.getItem('lody:electronLocalDataPlane') !== '0';
  } catch {
    return true;
  }
};

// Escape hatch for the Machine RPC response live transport. Unset (the normal
// case) leaves the SSE-first policy in charge; setting it pins one transport and
// disables the fallback/probe logic.
const resolveMachineRpcLiveTransportPin = (): LoroStreamsLiveTransport | undefined => {
  const configured = import.meta.env.VITE_LORO_STREAMS_RPC_LIVE_MODE;
  return configured === 'ws' || configured === 'sse' || configured === 'long-poll'
    ? configured
    : undefined;
};

// Generic registry for keyed control request/response round-trips: dedupes
// concurrent waiters on the same key, resolves null on timeout (the caller maps
// that to its own timeout message), and resolves the real response when handle()
// sees a match. Replaces the per-message-type copies of this machinery.
function createPendingResponseRegistry<T>(defaultTimeoutMs: number) {
  type Pending = {
    promise: Promise<T | null>;
    resolve: (value: T | null) => void;
    timeoutId: ReturnType<typeof setTimeout>;
  };
  const pending = new Map<string, Pending>();

  const wait = (key: string, timeoutMs: number = defaultTimeoutMs): Promise<T | null> => {
    const existing = pending.get(key);
    if (existing) {
      return existing.promise;
    }
    let resolve: (value: T | null) => void = () => {};
    const promise = new Promise<T | null>((nextResolve) => {
      resolve = nextResolve;
    });
    const timeoutId = setTimeout(
      () => {
        pending.delete(key);
        resolve(null);
      },
      Math.max(0, timeoutMs)
    );
    pending.set(key, { promise, resolve, timeoutId });
    return promise;
  };

  const handle = (key: string, message: T): void => {
    const entry = pending.get(key);
    if (entry) {
      clearTimeout(entry.timeoutId);
      pending.delete(key);
      entry.resolve(message);
    }
  };

  const clearAll = (): void => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timeoutId);
      entry.resolve(null);
    }
    pending.clear();
  };

  return { wait, handle, clearAll };
}

/**
 * Resolves a native Session's persisted history backend and owner machine from
 * Workspace Meta without opening a local LoroDoc replica. Once native Meta's
 * initial snapshot already contains an active row without `historyBackend`,
 * resolve as legacy Loro even if `machineId` is absent.
 */
export function awaitNativeSessionReaderMetadata(
  repo: Pick<LoroRepo, 'observeDocs'>,
  roomId: string,
  signal: AbortSignal
): Promise<{ historyBackend?: SessionHistoryBackendKind; machineId?: MachineId }> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('Runtime disposed'));
      return;
    }
    let meta: { historyBackend?: SessionHistoryBackendKind; machineId?: MachineId } = {};
    let exists = false;
    let fromInitialSnapshot = false;
    let settled = false;
    let unsubscribe = () => {};
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      unsubscribe();
      signal.removeEventListener('abort', aborted);
      if (error) reject(error);
      else resolve(meta);
    };
    const aborted = () => finish(new Error('Runtime disposed'));
    const evaluate = () => {
      if (settled) return;
      if (signal.aborted) {
        aborted();
        return;
      }
      if (meta.historyBackend) {
        if (meta.historyBackend !== 'roost' || meta.machineId) finish();
        return;
      }
      if (exists && (meta.machineId || fromInitialSnapshot)) {
        finish();
      }
    };
    signal.addEventListener('abort', aborted, { once: true });
    const observation = repo.observeDocs(
      (event) => {
        if (event.kind === 'doc-metadata') meta = { ...meta, ...event.patch };
        if (event.kind === 'doc-existence-changed') {
          if (event.to === 'deleted' || (event.to === 'missing' && exists)) {
            finish(new Error('Session was deleted'));
            return;
          }
          exists = event.to === 'active';
        }
        evaluate();
      },
      {
        query: { prefix: roomId },
        filter: {
          docIds: [roomId],
          kinds: ['doc-metadata', 'doc-existence-changed'],
          metadataFields: ['historyBackend', 'machineId'],
        },
      }
    );
    if (settled) {
      observation.unsubscribe();
      return;
    }
    unsubscribe = observation.unsubscribe;
    const snapshot = observation.snapshot.find((entry) => entry.docId === roomId);
    exists = Boolean(snapshot && !snapshot.deleted);
    fromInitialSnapshot = exists;
    meta = snapshot?.meta ?? {};
    if (snapshot?.deleted) finish(new Error('Session was deleted'));
    else evaluate();
  });
}

/**
 * Evaluates whether a native Roost Session's owning machine runs on this device's
 * local daemon (sharing the same native `loro-repo-rs` host process).
 */
export function isNativeRoostLocalTarget(
  machineId: MachineId,
  sendLocalMachineId: MachineId | null,
  targetRouter: Pick<WorkspaceTargetRouter, 'getPlaneForMachine'>
): boolean {
  return sendLocalMachineId === machineId || targetRouter.getPlaneForMachine(machineId) === 'local';
}

function projectCanonicalAgentConfigRow(
  row: Extract<CanonicalMachineFlockRow, { kind: 'agentConfig' }>
): AgentConfigMeta {
  const sessionDefaults =
    row.modelId !== undefined || row.modeId !== undefined
      ? {
          ...(row.modelId !== undefined ? { modelId: row.modelId } : {}),
          ...(row.modeId !== undefined ? { modeId: row.modeId } : {}),
          configOptionValues: {},
        }
      : undefined;
  return {
    id: row.id as AgentConfigMeta['id'],
    machineId: row.machineId as MachineId,
    name: row.name,
    description: undefined,
    agentType: row.agentType as AgentConfigMeta['agentType'],
    cliType: row.cliType as AgentConfigMeta['cliType'],
    env: {},
    ...(sessionDefaults ? { sessionDefaults } : {}),
  };
}

/**
 * Reads `agentConfig` rows for startup ACP refresh via one-shot canonical
 * `watchMachineFlock` when supported, falling back to `fallbackToFlock` only
 * when the canonical transport is absent or explicitly reports unsupported.
 */
export async function listStartupAgentConfigsForRuntime(args: {
  workspaceId: WorkspaceId;
  machineId: MachineId;
  signal: AbortSignal;
  fallbackToFlock: () => Promise<AgentConfigMeta[]>;
}): Promise<AgentConfigMeta[]> {
  if (args.signal.aborted) {
    return [];
  }
  const dataTransport = getCanonicalWorkspaceTransportProvider()?.createWorkspaceDataTransport?.(
    args.workspaceId
  );
  if (dataTransport?.watchMachineFlock) {
    try {
      let settled = false;
      let resolveFirst!: (configs: AgentConfigMeta[]) => void;
      let rejectFirst!: (error: unknown) => void;
      const firstEvent = new Promise<AgentConfigMeta[]>((resolve, reject) => {
        resolveFirst = resolve;
        rejectFirst = reject;
      });
      const settleResolve = (configs: AgentConfigMeta[]) => {
        if (settled) return;
        settled = true;
        resolveFirst(configs);
      };
      const settleReject = (error: unknown) => {
        if (settled) return;
        settled = true;
        rejectFirst(error);
      };
      const onAbort = () => settleResolve([]);
      args.signal.addEventListener('abort', onAbort, { once: true });
      let watchHandle: CanonicalDataWatchHandle | null = null;
      try {
        watchHandle = await dataTransport.watchMachineFlock(
          args.machineId,
          ['agentConfig'],
          (event) => {
            if (event.kind === 'snapshot' || event.kind === 'replace') {
              const configs = event.items
                .filter(
                  (item): item is Extract<CanonicalMachineFlockRow, { kind: 'agentConfig' }> =>
                    item.kind === 'agentConfig'
                )
                .map(projectCanonicalAgentConfigRow);
              settleResolve(configs);
            } else if (event.kind === 'closed' || event.kind === 'invalidated') {
              if (args.signal.aborted) {
                settleResolve([]);
              } else {
                settleReject(
                  new Error(
                    event.reason ??
                      `Machine flock watch ${event.kind} before initial agentConfig snapshot`
                  )
                );
              }
            }
          }
        );
        if (args.signal.aborted) {
          return [];
        }
        return await firstEvent;
      } finally {
        args.signal.removeEventListener('abort', onAbort);
        if (watchHandle) {
          await Promise.resolve(watchHandle.close()).catch(() => {});
        }
      }
    } catch (error) {
      if (args.signal.aborted) {
        return [];
      }
      if (!isCanonicalUnsupportedError(error)) {
        throw error;
      }
    }
  }
  if (args.signal.aborted) {
    return [];
  }
  return args.fallbackToFlock();
}

export async function createWorkspaceRuntime(deps: RuntimeDeps): Promise<WorkspaceRuntime> {
  deps.signal?.throwIfAborted();
  const egressAbort = new AbortController();
  const waitForContentAdmission = async (signal?: AbortSignal) => {
    const owned = signal ? AbortSignal.any([signal, egressAbort.signal]) : egressAbort.signal;
    owned.throwIfAborted();
    await deps.waitForContentAdmission?.(owned);
    owned.throwIfAborted();
  };
  const protectedContent = deps.content.mode === 'protected';
  if (protectedContent && !deps.e2ee) throw new Error('e2ee_transport_unavailable');
  if (
    protectedContent &&
    (!deps.e2eeLocalIdentity || deps.e2eeLocalIdentity.accountId !== deps.accountId)
  )
    throw new Error('e2ee_local_identity_required');
  const cacheIdentity = resolveWorkspaceRuntimeCacheIdentity(
    deps.workspaceId,
    desktopWindowId(),
    protectedContent ? deps.e2eeLocalIdentity : undefined
  );
  const createDeferred = <T>() => {
    let resolve: ((value: T | PromiseLike<T>) => void) | undefined;
    let reject: ((reason?: unknown) => void) | undefined;
    const promise = new Promise<T>((nextResolve, nextReject) => {
      resolve = nextResolve;
      reject = nextReject;
    });
    if (!resolve || !reject) {
      throw new Error('Failed to create deferred promise');
    }
    return { promise, resolve, reject };
  };

  // Routing is resolved lazily through the router (constructed right below);
  // until then the default all-transports route is fine because no transport
  // is registered yet.
  let resolveRoomTransportsImpl:
    | ((room: WorkspaceTransportRoom) => WorkspaceTransportRoute)
    | null = null;
  const repoStorage = createWorkspaceRepoStorage(cacheIdentity.repoDbName);
  const incompleteRecoveryStore = createWorkspaceIncompleteRecoveryStore(cacheIdentity.repoDbName);
  const openSessionWithSnapshot = createSessionSnapshotLoader(repoStorage);
  const repoOptions = {
    storageAdapter: repoStorage,
    metaDebounceCommitMs: 0,
    // Session metadata (what lists a Session) must reach disk with its history;
    // loro-repo's default 5 s trailing debounce let a crash drop new Sessions.
    metaPersistDebounceMs: 0,
    resolveRoomTransports: (room: WorkspaceTransportRoom) =>
      resolveRoomTransportsImpl?.(room) ?? { transportIds: ['cloud' as const] },
  };
  const legacyRoostDbName = protectedContent
    ? deps.e2eeLocalIdentity
      ? encryptedRoostReplicaDbName(encryptedLocalInstance(deps.e2eeLocalIdentity))
      : undefined
    : roostReplicaDbName(deps.accountId, deps.workspaceId);
  const nativeMeta =
    protectedContent || deps.syncMode === 'local' || Boolean(getIpcServices()?.nativeWorkspaceMeta)
      ? await openRendererNativeWorkspaceMeta(
          deps.workspaceId,
          repoStorage,
          cacheIdentity.repoDbName,
          deps.syncMode !== 'local'
        )
      : null;
  if (
    !nativeMeta &&
    (protectedContent || deps.syncMode !== 'local') &&
    getIpcServices()?.nativeWorkspaceMeta
  ) {
    markLegacyReplicaUse(cacheIdentity.repoDbName);
    if (legacyRoostDbName) markLegacyRoostUse(legacyRoostDbName);
  }
  const nativeFlockDocs = nativeMeta ? createRendererNativeFlockDocs(deps.workspaceId) : null;
  const nativeOwnsToday =
    nativeMeta !== null &&
    (await getIpcServices()?.nativeWorkspaceMeta?.ownsTodayPages({
      workspaceId: deps.workspaceId,
    })) === true;
  // Only the Rust app-server supports native per-session protection. The
  // shared TS host uses the paired provider for these documents and history.
  const externalPrivate = protectedContent && !getElectronIpcBridgeOverride()?.privateSessions;
  const syncMode: PlatformSyncMode = protectedContent
    ? 'cloud'
    : (deps.syncMode ?? (isElectronLocalDataPlaneEnabled() ? 'dual' : 'cloud'));
  // Historical name: true whenever a local plane exists (dual OR local).
  const electronLocalDataPlane = syncMode !== 'cloud';
  // False only on the local-only platform: no Streams member, no token
  // provider, no cloud presence/RPC — zero cloud I/O by construction.
  const cloudPlaneEnabled = syncMode !== 'local';
  const appServerBridge = getElectronIpcBridgeOverride();
  const streamsPlane: WorkspaceStreamsPlane = !cloudPlaneEnabled
    ? { kind: 'local-only' }
    : nativeMeta !== null && appServerBridge?.appServerStreams === true
      ? { kind: 'app-server', bridge: appServerBridge }
      : { kind: 'renderer-streams' };
  const protectedDispatchAvailable =
    protectedContent &&
    Boolean(
      deps.e2ee?.supportsDispatch !== false &&
      deps.e2ee?.prepareDispatch &&
      deps.e2ee.acceptDispatchResponse &&
      (streamsPlane.kind === 'app-server' || deps.e2ee.createRpcTokenProvider)
    );
  const protectedRpcAvailable =
    protectedDispatchAvailable &&
    Boolean(
      deps.e2ee?.supportsRpc !== false &&
      deps.e2ee?.prepareFeatureRpc &&
      deps.e2ee.acceptFeatureRpcResponse &&
      deps.e2ee.prepareDispatch &&
      deps.e2ee.acceptDispatchResponse &&
      (streamsPlane.kind === 'app-server' || deps.e2ee.createRpcTokenProvider)
    );
  const ownsNativeDoc = (docId: string) =>
    !(externalPrivate && docId.startsWith('session-ps1_')) &&
    isNativeDocId(docId) &&
    (nativeOwnsToday || !isNativeTodayDocId(docId));
  const legacyOptions = {
    ...repoOptions,
    metaPeerPool: rendererMetaPeers(JSON.stringify([deps.accountId, cacheIdentity.repoDbName])),
  };
  const repo =
    nativeMeta && nativeFlockDocs
      ? await LoroRepo.createWithExternalMetadata(
          {
            ...repoOptions,
            externalFlockDocs: nativeFlockDocs,
            externalDocs: createRendererNativeDocs(
              deps.workspaceId,
              repoStorage,
              cacheIdentity.repoDbName,
              ownsNativeDoc
            ),
          },
          nativeMeta
        )
      : await LoroRepo.create(legacyOptions);
  if (!nativeMeta) await leaseMetaPeer(repo, legacyOptions.metaPeerPool);
  const machineFlockRuntime = {
    repo,
    workspaceId: deps.workspaceId,
    engineOwnsMachineFlocks: nativeFlockDocs !== null,
  };
  // Bound to this replica's immutable account/workspace/content admission.
  // Cloud adapter replacement must not renew its incomplete-recovery budget.
  const incompleteRecoveryScope = {};
  // E2E-only protected transport evidence; absent outside a probe-enabled window.
  const transportEffects = protectedContent ? clientLossEffects(deps.workspaceId) : null;
  transportEffects?.ownerOpened();
  let cloudStreamCounted = false;
  const countCloudStream = () => {
    if (!transportEffects || cloudStreamCounted) return;
    cloudStreamCounted = true;
    transportEffects.streamAttached();
  };
  // Removal stays best-effort for its callers; only a confirmed removal ends the count.
  const removeCloudTransport = (expected?: typeof cloudStreamsTransport) => {
    if (expected === undefined || cloudStreamsTransport === expected) {
      cloudStreamsTransport = null;
    }
    durableStreamsBaseUrl = null;
    return repo.removeTransport('cloud', { close: true }).then(
      () => {
        if (!cloudStreamCounted) return;
        cloudStreamCounted = false;
        transportEffects?.streamRemoved(true);
      },
      () => {
        if (cloudStreamCounted) transportEffects?.streamRemoved(false);
      }
    );
  };
  // Liveness invariant: opening a workspace must never wait forever on rebuildable
  // local cache. Loro Streams cursors are checkpoints, not source-of-truth data, so
  // a broken IndexedDB cursor store must fail open and let Streams bootstrap/catch up.
  // This store serves LoroDoc rooms only: Meta and named Flock progress is
  // replica-bound and restored by the repo's own IndexedDB with the data it covers.
  const remoteCursorStore = createResilientRemoteCursorStore({
    dbName: cacheIdentity.remoteCursorDbName,
    onWarning: (message, context) => {
      console.warn(message, {
        workspaceId: deps.workspaceId,
        ...context,
      });
    },
    onEvent: (message, context) => {
      if (!isRemoteCursorDebugEnabled()) return;
      console.debug(message, {
        workspaceId: deps.workspaceId,
        ...context,
      });
    },
  });

  // Writes a cloud legacy replica (encrypted or plaintext) never uploaded reach
  // the engine as this window's ordinary writes; startup never waits for it.
  const legacyBacklogReplay = new AbortController();
  const e2ee = protectedContent ? deps.e2ee : undefined;
  if (nativeMeta && (e2ee || deps.syncMode !== 'local'))
    void replayRendererLegacyBacklog({
      workspaceId: deps.workspaceId,
      replicaName: cacheIdentity.repoDbName,
      ...(legacyRoostDbName ? { roostDbName: legacyRoostDbName } : {}),
      // Read per round: encrypted bucket is known only after the first content token.
      bucketId: () => (e2ee ? (e2ee.bucketId() ?? undefined) : LORO_STREAMS_BUCKET_ID),
      gatewayOrigins: [import.meta.env.VITE_LORO_STREAMS_BASE_URL].filter(
        (url): url is string => typeof url === 'string' && url.length > 0
      ),
      storage: repoStorage,
      docCursors: remoteCursorStore,
      meta: nativeMeta,
      isSessionDoc: (docId) => isNativeSessionDocId(docId) && ownsNativeDoc(docId),
      isReplicaDoc: (docId) => isNativeReplicaDocId(docId) && ownsNativeDoc(docId),
      signal: legacyBacklogReplay.signal,
      // Warn level so main's log keeps every round: it runs only on the native engine.
      onRound: (replay) =>
        console.warn('[native-meta] legacy backlog replay round', {
          workspaceId: deps.workspaceId,
          written: replay.written,
          refused: replay.refused.length,
          deferred: replay.deferred.length,
          unrecognized: replay.unrecognized.length,
        }),
    }).catch((error: unknown) => {
      console.warn('[native-meta] legacy backlog replay failed; retrying on next start', {
        workspaceId: deps.workspaceId,
        error: String((error as Error | undefined)?.message ?? error),
      });
    });

  const transportReady = createDeferred<void>();
  // Runtime dispose intentionally rejects this deferred; swallow that expected rejection.
  void transportReady.promise.catch(() => {});
  const sharedWindowDocuments = new Map<string, LoroDoc>();
  const windowBootstrap =
    syncMode === 'local' && typeof BroadcastChannel !== 'undefined'
      ? createLocalWindowBootstrap(repo, deps.workspaceId, sharedWindowDocuments)
      : null;
  let notifyTargetRouteChange = (): void => {};
  const targetRouter = new WorkspaceTargetRouter({
    repo,
    syncMode,
    onRouteChange: () => notifyTargetRouteChange(),
  });
  resolveRoomTransportsImpl = (room) => targetRouter.resolveTransportRoute(room);
  let localTransportAttachPromise: Promise<void> | null = null;
  let localStartupPromise: Promise<void> | null = null;
  let initialTokenAttachPromise: Promise<void> | null = null;
  let localLoroTransport: LocalLoroTransportAdapter | null = null;
  let localMachineMonitorTransport: WorkspaceLocalMachineMonitorTransport | null = null;
  let localDataPlaneConnectionDispose: (() => void) | null = null;
  let localPresenceUnsubscribe: (() => void) | null = null;
  let transportAttached = false;
  let authToken: string | null = null;
  let authTokenResolved = deps.token === null;
  const authTokenWaiters = new Set<() => void>();
  const activeRoostReplicas = new Set<RoostHistoryReplica>();
  const closingRoostReplicas = new Set<Promise<void>>();
  const unsubscribeRoostRole = protectedContent
    ? deps.e2ee?.codeCollabRole?.subscribe(() => {
        if (disposePromise || deps.e2ee?.codeCollabRole?.get() !== 'write') return;
        for (const replica of activeRoostReplicas) replica.refresh();
      })
    : undefined;
  const unsubscribeRoostEpochReady = protectedContent
    ? deps.e2ee?.epochReady?.subscribe(() => {
        if (disposePromise) return;
        for (const replica of activeRoostReplicas) replica.refresh();
      })
    : undefined;
  const notifyAuthTokenWaiters = () => {
    for (const wake of authTokenWaiters) wake();
    authTokenWaiters.clear();
  };
  const waitForInitialAuthToken = (signal?: AbortSignal): Promise<void> => {
    if (authToken || authTokenResolved || disposePromise) return Promise.resolve();
    if (signal?.aborted) {
      return Promise.reject(
        signal.reason ?? new DOMException('Streams access aborted', 'AbortError')
      );
    }
    return new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        authTokenWaiters.delete(onWake);
        signal?.removeEventListener('abort', onAbort);
      };
      const onWake = () => {
        cleanup();
        resolve();
      };
      const onAbort = () => {
        cleanup();
        reject(signal?.reason ?? new DOMException('Streams access aborted', 'AbortError'));
      };
      authTokenWaiters.add(onWake);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  };
  let resumePendingInputs: (() => void) | null = null;
  let cloudTransportAttached = false;
  let cloudTransportAttachPromise: Promise<void> | null = null;
  let cloudTransportDetachPromise: Promise<void> | null = null;
  let metaSub: RepoRoomSubscription | null = null;
  let cloudMetaTracker: RoomSyncTracker | null = null;
  let cloudStreamsTransport: {
    syncMeta: (
      flock: ReturnType<LoroRepo['getMeta']>,
      options?: { signal?: AbortSignal; timeoutMs?: number }
    ) => Promise<{ ok: boolean }>;
  } | null = null;
  let sessionStreamGcScheduler: SessionStreamGcScheduler | null = null;
  let unsubscribeSessionStreamGcAbort: (() => void) | null = null;
  let streamsTokenProvider: LoroStreamsTokenProviderLegacy | null = null;
  let streamsTokenAbort: AbortController | null = null;
  // One long-lived auth callback per provider. `createAuthCallback()` remembers
  // the last token it handed out, which is the only fallback left when a
  // transport reports `unauthorized` without a `previousToken`. A callback
  // created per invocation always starts with an empty memory and would make
  // the provider return the rejected token unchanged.
  let streamsTokenAuthCallback: ReturnType<
    LoroStreamsTokenProviderLegacy['createAuthCallback']
  > | null = null;
  let streamsWebSocketAuth: NonNullable<LoroStreamsWebSocketOptions['auth']> | null = null;
  let lastStreamsToken: string | undefined;
  let jsonStreamClient: LoroStreamsJsonStreamClient | null = null;
  let machineRpcStreamsClientReady: Promise<LoroStreamsJsonStreamClient> | null = null;
  let transportStreamsBaseUrl: string | null = null;
  let durableStreamsBaseUrl: string | null = null;
  let detachMetaRoomStatusListener: (() => void) | null = null;
  let metaRoomJoinPromise: Promise<void> | null = null;
  // Meta room health tracker, registered in roomSyncRegistry like every other
  // room (durable sessions, presence). Recreated fresh on each
  // ensureMetaRoomSynced cycle so stale first-sync/status state from a
  // previous transport attach can never leak into the next one.
  let metaTracker: RoomSyncTracker | null = null;
  let initialMetaSyncCompleted = false;
  let initialMetaSyncFailed = false;
  let metaFirstSyncRecovery: Promise<void> | null = null;
  let metaRemoteCursorInvalidated = false;
  // Whether the suspect Meta checkpoint named by the bypass marker has actually
  // been deleted in this page lifetime. The marker may only be cleared then: a
  // Meta session that resumed from an undeleted suspect checkpoint can sync
  // "successfully" while still missing the prefix it skipped.
  let suspectMetaCheckpointDropped = false;
  // Dual mode: whether the CURRENT cloud attach deleted the suspect Meta
  // checkpoint. The dual runtime watches its local Meta binding, which usually
  // synced before the cloud plane existed, so only the cloud binding's first
  // sync after such a delete may clear the marker.
  let cloudAttachDroppedSuspectCheckpoint = false;
  const metaSyncState = (): RoomSyncState =>
    repo.metadataMode === 'external' ? 'synced' : (metaTracker?.getSyncState() ?? 'idle');

  const workspaceId: WorkspaceId = deps.workspaceId;
  const streamsWebSocketEnabled =
    streamsPlane.kind === 'renderer-streams'
      ? isLoroStreamsWebSocketEnabled(
          deps.streamsWebSocketEnabled,
          import.meta.env.VITE_LORO_STREAMS_WS_ENABLED
        )
      : false;
  const encryptedRpcWarmEnabled =
    protectedDispatchAvailable && (streamsPlane.kind === 'app-server' || streamsWebSocketEnabled);

  // Analytics is side-effect-only: never let a capture path throw into the
  // runtime control flow. The caller wires `onAnalyticsEvent` to PostHog.
  const emitAnalytics = (name: string, properties: Record<string, unknown>): void => {
    if (!deps.onAnalyticsEvent) {
      return;
    }
    try {
      deps.onAnalyticsEvent({
        name,
        properties: { workspace_id: workspaceId, ...properties },
      });
    } catch (error) {
      console.warn('createWorkspaceRuntime: analytics emit failed', { name, error });
    }
  };

  const classifyMetaSyncReason = (error: unknown): SyncReason => {
    if (isTimeoutError(error)) {
      return 'timeout';
    }
    const message =
      error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
    if (message.includes('token')) {
      return 'token_fetch_failed';
    }
    if (message.includes('cursor')) {
      return 'cursor_degraded';
    }
    if (message.includes('auth')) {
      return 'fatal_auth';
    }
    if (message.includes('reject')) {
      return 'rejected_by_server';
    }
    if (
      message.includes('transport') ||
      message.includes('network') ||
      message.includes('connect')
    ) {
      return 'transport_error';
    }
    return 'unknown';
  };

  let latestLocalOriginPresenceStates: LodyPresenceStateMap = {};
  let latestCloudPresenceStates: LodyPresenceStateMap = {};
  let latestPresenceStates: LodyPresenceStateMap = {};
  const duplicateMachines = new DuplicateMachineDetector();
  const publishMergedPresence = (): void => {
    latestPresenceStates = mergePresenceSnapshots(
      latestLocalOriginPresenceStates,
      latestCloudPresenceStates
    );
    deps.onPresenceSnapshot?.(latestPresenceStates);
  };
  const acceptCloudPresence = (states: LodyPresenceStateMap): void => {
    latestCloudPresenceStates = states;
    deps.onDuplicateMachineIds?.(duplicateMachines.observe(states, getServerNow()));
    publishMergedPresence();
  };
  const wsAuthPoolKey = loroStreamsWebSocketAuthPoolKey(workspaceId, deps.accountId);
  const ephemeralMode = streamsPlane.kind === 'app-server' ? 'app-server' : 'streams';
  const appServerPresenceAdapter =
    streamsPlane.kind === 'app-server'
      ? createAppServerEphemeralAdapter({
          bridge: streamsPlane.bridge,
          workspaceId,
          channel: 'presence',
          ttlMs: LODY_PRESENCE_TTL_MS,
          onWarning: (message, context) => console.warn(message, context),
        })
      : undefined;
  const appServerMonitorAdapter =
    streamsPlane.kind === 'app-server'
      ? createAppServerEphemeralAdapter({
          bridge: streamsPlane.bridge,
          workspaceId,
          channel: 'machine-monitor',
          ttlMs: LODY_MACHINE_MONITOR_STATE_TTL_MS,
          onWarning: (message, context) => console.warn(message, context),
        })
      : undefined;
  const appServerSuggestionsAdapter =
    streamsPlane.kind === 'app-server'
      ? createAppServerEphemeralAdapter({
          bridge: streamsPlane.bridge,
          workspaceId,
          channel: 'prompt-suggestions',
          ttlMs: PROMPT_SUGGESTION_TTL_MS,
          readOnly: true,
          onWarning: (message, context) => console.warn(message, context),
        })
      : undefined;
  const presenceTransport = new WorkspacePresenceTransport({
    workspaceId,
    authPoolKey: wsAuthPoolKey,
    mode: ephemeralMode,
    minimal: protectedContent,
    ...(appServerPresenceAdapter
      ? {
          createStore: appServerPresenceAdapter.createStore,
          createTransport: appServerPresenceAdapter.createTransport,
        }
      : {}),
    onSnapshot: acceptCloudPresence,
    onWarning: (message, context) => {
      console.warn(message, context);
    },
  });
  const machineMonitorTransport = new WorkspaceMachineMonitorTransport({
    workspaceId,
    authPoolKey: wsAuthPoolKey,
    mode: ephemeralMode,
    ...(appServerMonitorAdapter
      ? {
          createStore: appServerMonitorAdapter.createStore,
          createTransport: appServerMonitorAdapter.createTransport,
        }
      : {}),
    onWarning: (message, context) => console.warn(message, context),
  });
  const promptSuggestions = new WorkspacePromptSuggestions({
    workspaceId,
    authPoolKey: wsAuthPoolKey,
    mode: ephemeralMode,
    resolvePlane: (machineId) => targetRouter.getPlaneForMachine(machineId),
    ...(appServerSuggestionsAdapter
      ? {
          createStore: appServerSuggestionsAdapter.createStore,
          createTransport: appServerSuggestionsAdapter.createTransport,
        }
      : {}),
    onWarning: (message) => console.warn(message),
  });
  const targetMachineMonitor = new TargetRoutedMachineMonitor(
    targetRouter,
    machineMonitorTransport
  );

  const watchHandles: RepoWatchHandle[] = [];
  // Grace period before disposing an idle session store (and leaving its room).
  // Long enough to survive session switching without reconnecting.
  const STORE_RELEASE_DELAY_MS = 600_000;
  const TODAY_IDLE_PAGE_CAP = 12;
  // A Today page's failed registration or join backs off to 5 minutes: many open
  // pages retrying every 30s added up to real backend load.
  const TODAY_RETRY_BASE_DELAY_MS = 1_000;
  const TODAY_RETRY_MAX_DELAY_MS = 300_000;
  const todayPageRetryDelayMs = (attempt: number) => {
    const exponential = Math.min(
      TODAY_RETRY_MAX_DELAY_MS,
      TODAY_RETRY_BASE_DELAY_MS * 2 ** Math.min(attempt, 20)
    );
    // ±20% jitter so pages that failed together do not retry together.
    const jittered = exponential * (0.8 + Math.random() * 0.4);
    return Math.min(TODAY_RETRY_MAX_DELAY_MS, Math.round(jittered));
  };
  // Short grace period before leaving an inactive session room. This avoids
  // reconnect churn during quick tab switches while keeping SSE fan-out bounded.
  const SESSION_ROOM_SYNC_RELEASE_DELAY_MS = 2_000;
  const RECONNECT_BACKSTOP_INTERVAL_MS = 60_000;
  let disposePromise: Promise<void> | null = null;
  let disposeAttempt: Promise<void> | null = null;
  let uncertainRepoClose = false;
  const closedSteps = new Set<WorkspaceCloseStage>();
  const reportedCloseFailures = new Set<WorkspaceCloseStage>();
  const closeStep = async (stage: WorkspaceCloseStage, close: () => void | Promise<void>) => {
    if (closedSteps.has(stage)) return;
    try {
      await close();
      closedSteps.add(stage);
    } catch (error) {
      if (!reportedCloseFailures.has(stage)) {
        reportedCloseFailures.add(stage);
        reportWorkspaceCloseFailure(stage, error);
      }
      throw error;
    }
  };
  const sessionReaderAbort = new AbortController();
  const sessionReaderWakeListeners = new Set<() => void>();
  let reconnectingStatusTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectingStatusVisible = false;
  let localReconnectLoop: LocalReconnectLoop | null = null;
  let cloudReconnectLoop: LocalReconnectLoop | null = null;
  // Web only: retries a durable transport attach that failed while a token is
  // held (see attachWebDurableTransport). Room trackers cannot see this state:
  // no room exists before the transport attaches.
  let webAttachReconnectLoop: LocalReconnectLoop | null = null;
  let webTransportAttachPending: { startPresence: boolean } | null = null;
  let webTransportAttach: { generation: number; promise: Promise<void> } | null = null;
  // Bumped by every teardownTransport (token change, sign-out, dispose, meta
  // recovery). An attach belongs to the generation it started in; once that
  // generation is torn down it must not publish provider, transport or state.
  let webAttachGeneration = 0;
  const pendingWebAttaches = new Set<Promise<void>>();
  const pendingCloudRejoins = new Set<Promise<void>>();
  const sessionStoreSyncRetriers = new Map<SessionId, () => Promise<void>>();
  const rejoinTrackedRoomBinding = (
    binding: { rejoin: () => Promise<void> },
    label: string
  ): Promise<void> => {
    if (disposePromise) return Promise.resolve();
    // Timeout ends this wait, not SDK work. Disposal joins raw attempts via `pendingCloudRejoins`.
    const rejoin = binding.rejoin().finally(() => {
      pendingCloudRejoins.delete(rejoin);
    });
    pendingCloudRejoins.add(rejoin);
    return withTimeout(
      rejoin,
      CLOUD_REJOIN_TIMEOUT_MS,
      `Timeout rejoining room binding (${label})`
    ).catch(() => undefined);
  };
  // loro-repo registers a transport synchronously when addTransport starts and
  // only resolves after routing live rooms, so an in-flight add is already live.
  // Generations do not wait for each other, so adds of several generations can
  // be in flight at once; each clears only its own entry.
  const webCloudAddsInFlight = new Set<number>();
  let reconnectBackstopTimer: ReturnType<typeof setInterval> | null = null;
  let releaseIdleDocumentStoresBeforeReconnect: () => Promise<void> = async () => {};
  // Background eager-sync coordinator. Assigned once all of its port
  // dependencies (session store cache, env handlers) are in scope; started from
  // the meta-room first-sync callback after the startup navigation cooldown, so
  // it never blocks or competes with meta sync. Placeholder mirrors the
  // releaseIdleDocumentStoresBeforeReconnect pattern above.
  let backgroundSyncCoordinator: BackgroundSyncCoordinator | null = null;
  let backgroundSyncCoordinatorStartPromise: Promise<void> | null = null;
  let backgroundSyncHighWaterStore: EagerSyncHighWaterCache | null = null;
  let eagerSyncWorkerClient: ReturnType<typeof createEagerSyncWorkerClient> | null = null;
  let cancelDelayedBackgroundSyncStart: (() => void) | null = null;
  let startBackgroundSyncCoordinator: () => void = () => {};

  const markMetaRemoteCursorBypass = (reason: string): void => {
    // A new suspicion is not covered by a delete that happened before it.
    cloudAttachDroppedSuspectCheckpoint = false;
    const storage = getBrowserLocalStorage();
    if (!storage) {
      return;
    }
    try {
      storage.setItem(
        getMetaRemoteCursorBypassStorageKey(workspaceId),
        JSON.stringify({
          workspaceId,
          reason,
          createdAtMs: Date.now(),
        })
      );
      console.warn('createWorkspaceRuntime: marked meta remote cursor for startup bypass', {
        workspaceId,
        reason,
      });
    } catch (error) {
      console.warn('createWorkspaceRuntime: failed to mark meta remote cursor bypass', {
        workspaceId,
        reason,
        error,
      });
    }
  };

  const isMetaRemoteCursorBypassActive = (): boolean => {
    const storage = getBrowserLocalStorage();
    if (!storage) {
      return false;
    }
    try {
      return storage.getItem(getMetaRemoteCursorBypassStorageKey(workspaceId)) !== null;
    } catch {
      return false;
    }
  };

  const clearMetaRemoteCursorBypass = (): void => {
    const storage = getBrowserLocalStorage();
    if (!storage) {
      return;
    }
    try {
      storage.removeItem(getMetaRemoteCursorBypassStorageKey(workspaceId));
      console.info('createWorkspaceRuntime: cleared meta remote cursor startup bypass', {
        workspaceId,
      });
    } catch (error) {
      console.warn('createWorkspaceRuntime: failed to clear meta remote cursor bypass', {
        workspaceId,
        error,
      });
    }
  };

  const getStreamsBaseUrlForProvider = (provider: LoroStreamsTokenProviderLegacy | null): string =>
    provider?.getGatewayBaseUrl() ??
    getLoroStreamsBaseUrl(import.meta.env.VITE_LORO_STREAMS_BASE_URL);

  const getStreamsShardHostSuffixForProvider = (
    provider: LoroStreamsTokenProviderLegacy | null
  ): string | undefined => provider?.getShardHostSuffix();

  const getMetaStreamUrl = (baseUrl: string): string => {
    const bucketId = protectedContent ? deps.e2ee?.bucketId() : undefined;
    if (protectedContent && !bucketId) throw new Error('e2ee_content_configuration');
    return getWorkspaceMetaStreamUrl(workspaceId, baseUrl, bucketId ?? undefined);
  };

  // The Meta checkpoint was captured with this window's hydrated meta Flock
  // when the repo was created; deleting it makes the next Meta session bootstrap.
  const deleteMetaCheckpoint = async (metaStreamUrl: string): Promise<void> => {
    await repo
      .getReplicaCheckpointStore({ kind: 'meta', flock: repo.getMeta() })
      .delete?.(metaStreamUrl);
  };

  const invalidateMetaRemoteCursor = async (reason: string, error: unknown): Promise<void> => {
    // Remote cursors only exist for the Streams plane; the local-only
    // platform has neither the cursor rows nor a provider to derive URLs from.
    if (!cloudPlaneEnabled) {
      return;
    }
    markMetaRemoteCursorBypass(reason);
    if (metaRemoteCursorInvalidated) {
      return;
    }

    suspectMetaCheckpointDropped = false;
    const metaStreamId = getLoroMetaStreamId(workspaceId);
    try {
      // Throws before a Streams provider exists; the marker then makes the
      // next cloud attach delete the checkpoint instead.
      await deleteMetaCheckpoint(
        getMetaStreamUrl(
          transportStreamsBaseUrl ?? getStreamsBaseUrlForProvider(streamsTokenProvider)
        )
      );
      // One-shot per lifetime only once the delete really happened; a failed
      // delete leaves the marker set and lets the next failure or attach retry.
      metaRemoteCursorInvalidated = true;
      suspectMetaCheckpointDropped = true;
      console.warn('Deleted Loro Streams meta remote cursor after sync failure', {
        workspaceId,
        metaStreamId,
        reason,
        error,
      });
    } catch (deleteError) {
      console.warn('Failed to delete Loro Streams meta remote cursor after sync failure', {
        workspaceId,
        metaStreamId,
        reason,
        error,
        deleteError,
      });
    }
  };

  // While the bypass marker is set, every new Meta session must start without
  // the suspect checkpoint (a previous page lifetime may have failed or timed
  // out before deleting it). Callers check the marker synchronously, so an
  // unmarked attach keeps its timing. This is a hard precondition of attaching
  // the cloud transport: a failed delete rejects the attach, keeps the marker,
  // and leaves the retry to the existing attach/reconnect paths.
  const dropSuspectMetaCheckpointBeforeAttach = async (streamsBaseUrl: string): Promise<void> => {
    await deleteMetaCheckpoint(getMetaStreamUrl(streamsBaseUrl));
    suspectMetaCheckpointDropped = true;
  };

  const clearReconnectingStatusTimer = () => {
    if (!reconnectingStatusTimer) {
      return;
    }
    clearTimeout(reconnectingStatusTimer);
    reconnectingStatusTimer = null;
  };

  const isBrowserOnline = (): boolean => {
    if (typeof navigator === 'undefined') {
      return true;
    }
    return navigator.onLine;
  };

  // Keyed registry of per-room sync trackers. Replaces the previous anonymous
  // Set<RoomSyncTracker>: serves hasReconnectableProblem() and additionally
  // exposes the joined / recently-synced room sets the background eager-sync
  // coordinator consumes. `onTrackerStateChange` is a lazy arrow so it can refer
  // to notifyConnectionStateInputsChanged (defined below) — it is only invoked
  // later, when a tracker's state actually changes.
  const roomSyncRegistry = createRoomSyncRegistry({
    clock: { now: () => Date.now() },
    onTrackerStateChange: () => notifyConnectionStateInputsChanged(),
  });

  const canRunLocalReconnect = (): boolean =>
    transportAttached &&
    !disposePromise &&
    (electronLocalDataPlane || (!!authToken && isBrowserOnline()));

  const cloudMetaSyncRoomId = `cloud-meta:${getLoroMetaStreamId(workspaceId)}`;
  const isEphemeralHealthRoom = (roomId: string): boolean =>
    roomId.startsWith('presence:') ||
    roomId.startsWith('machine-monitor:') ||
    roomId.startsWith('prompt-suggestions:');
  const isCloudHealthRoom = (roomId: string): boolean => {
    if (isEphemeralHealthRoom(roomId)) {
      return true;
    }
    if (roomId === cloudMetaSyncRoomId) {
      return true;
    }
    return targetRouter.getPlaneForDocRoom(roomId) === 'cloud';
  };

  const isLocalHealthRoom = (roomId: string): boolean =>
    roomId === getLoroMetaStreamId(workspaceId) ||
    targetRouter.getPlaneForDocRoom(roomId) === 'local';

  // Every connection (meta room, durable session rooms, presence) reports
  // health into roomSyncRegistry, so "anything broken?" is a single scan.
  const hasReconnectableProblem = (): boolean =>
    canRunLocalReconnect() &&
    roomSyncRegistry.anyNeedsReconnect(
      electronLocalDataPlane
        ? isLocalHealthRoom
        : streamsPlane.kind === 'app-server'
          ? (roomId) => !isEphemeralHealthRoom(roomId)
          : undefined
    );

  const canRunCloudReconnect = (): boolean =>
    streamsPlane.kind !== 'local-only' &&
    electronLocalDataPlane &&
    !disposePromise &&
    !!authToken &&
    isBrowserOnline();

  // Inspect all cloud bindings, including cloud-readiness rooms. Registry
  // projection must not hide a failing member of a dual-homed room.
  const listCloudTransportProblemEntries = () =>
    repo
      .transportRooms('cloud')
      .filter(
        (entry) =>
          entry.subscription.status === 'error' || entry.subscription.status === 'disconnected'
      );

  const listCloudTransportProblemRooms = (): string[] =>
    listCloudTransportProblemEntries().map((entry) => `${entry.room.kind}:${entry.room.id}`);

  const hasCloudReconnectableProblem = (): boolean => {
    if (!canRunCloudReconnect()) return false;
    if (!cloudTransportAttached) return true;
    if (streamsPlane.kind !== 'renderer-streams') return false;
    return (
      roomSyncRegistry.anyNeedsReconnect(isCloudHealthRoom) ||
      listCloudTransportProblemRooms().length > 0
    );
  };

  const notifyConnectionStateInputsChanged = () => {
    for (const wake of sessionReaderWakeListeners) wake();
    localReconnectLoop?.update();
    cloudReconnectLoop?.update();
    emitControlConnectionState();
  };

  const docRoomReadinessRebinders = new Set<() => void>();

  notifyTargetRouteChange = () => {
    void repo.refreshTransportRoutes().catch(() => undefined);
    for (const rebind of docRoomReadinessRebinders) {
      rebind();
    }
    targetMachineMonitor.refreshRoutes();
    promptSuggestions.refreshRoutes();
    notifyConnectionStateInputsChanged();
  };

  const createTrackedRoomSyncTracker = (roomId: string): RoomSyncTracker => {
    const tracker = createRoomSyncTracker(roomId);
    // The registry owns the state subscription (it forwards to
    // notifyConnectionStateInputsChanged via onTrackerStateChange) and the
    // joined / lastSyncedAt bookkeeping.
    const untrack = roomSyncRegistry.track(tracker);
    const disposeTracker = tracker.dispose;

    return {
      ...tracker,
      dispose: () => {
        untrack();
        disposeTracker();
      },
    };
  };

  // Selection, not merging: readiness/health per room reads exactly one
  // plane's stable binding (local for dual-homed local rooms, cloud
  // otherwise). If ownership resolves to local AFTER a room joined (for
  // example while local machine identity was still pending), active room
  // trackers rebind on notifyTargetRouteChange() instead of staying pinned to
  // the cloud binding.
  const readinessBindingForDocRoom = (sub: RepoRoomSubscription, roomId: string) =>
    sub.subscription(targetRouter.getReadinessTransportForRoom({ kind: 'doc', id: roomId }));

  /**
   * Sync wait for a doc store. A binding whose transport is not attached
   * ('detached': signed out, offline, or a route migration that has not
   * finished re-attaching) has nothing to wait ON — loro-repo REJECTS there,
   * which would surface as a user-visible send/edit failure while the data is
   * simply pending. Treat it as a no-op, matching how every other consumer
   * reads 'detached' as idle.
   */
  const waitUntilRoomSynced = async (sub: RepoRoomSubscription, roomId: string): Promise<void> => {
    const binding = readinessBindingForDocRoom(sub, roomId);
    if (binding.status === 'detached') {
      return;
    }
    await binding.waitUntilSynced();
  };

  // Event-driven repair nudge: a dual-homed room's cloud binding turning
  // unhealthy must wake the cloud reconnect loop without waiting for the
  // 60s backstop. The binding is stable across cloud detach/attach cycles.
  const watchCloudBindingForRepair = (sub: RepoRoomSubscription): (() => void) =>
    sub.subscription('cloud').onStatusChange(() => notifyConnectionStateInputsChanged());

  const resolveControlConnectionState = (): LodyControlConnectionState => {
    return resolveWorkspaceControlConnectionState({
      hasAuthToken: electronLocalDataPlane || !!authToken,
      browserOnline: electronLocalDataPlane || isBrowserOnline(),
      transportAttached,
      metaSyncState: metaSyncState(),
      initialMetaSyncCompleted,
      initialMetaSyncFailed,
    });
  };

  type PendingSessionCreateResponse = {
    promise: Promise<SessionCreateResponse | null>;
    resolve: (value: SessionCreateResponse | null) => void;
    timeoutId: ReturnType<typeof setTimeout>;
  };

  type PendingSessionCancelResponse = {
    promise: Promise<SessionCancelResponse | null>;
    resolve: (value: SessionCancelResponse | null) => void;
    timeoutId: ReturnType<typeof setTimeout>;
  };

  type PendingSessionChatResponse = {
    promise: Promise<SessionChatResponse | null>;
    resolve: (value: SessionChatResponse | null) => void;
    timeoutId: ReturnType<typeof setTimeout>;
  };

  type PendingMachineStatusResponse = {
    promise: Promise<MachineStatusResponse | null>;
    resolve: (value: MachineStatusResponse | null) => void;
    timeoutId: ReturnType<typeof setTimeout>;
  };

  type PendingMachinePingResponse = {
    promise: Promise<MachinePingResponse | null>;
    resolve: (value: MachinePingResponse | null) => void;
    timeoutId: ReturnType<typeof setTimeout>;
  };

  const pendingSessionCreateResponses = new Map<SessionId, PendingSessionCreateResponse>();
  const sessionCreateResponseCache = new Map<SessionId, SessionCreateResponse>();

  const pendingSessionCancelResponses = new Map<SessionId, PendingSessionCancelResponse>();

  const pendingMachineStatusResponses = new Map<MachineId, PendingMachineStatusResponse>();
  const pendingMachinePingResponses = new Map<string, PendingMachinePingResponse>();
  const machineAcpBinaryStatusRegistry =
    createPendingResponseRegistry<MachineAcpBinaryStatusResponse>(30000);
  const machineAcpBinaryInstallRegistry =
    createPendingResponseRegistry<MachineAcpBinaryInstallResponse>(300000);
  const machineAcpAuthenticateRegistry =
    createPendingResponseRegistry<MachineAcpAuthenticateResponse>(300000);
  const machineRestartRegistry = createPendingResponseRegistry<MachineRestartResponse>(
    MACHINE_RESTART_RPC_TIMEOUT_MS
  );
  const machineUpgradeRegistry = createPendingResponseRegistry<MachineUpgradeResponse>(
    MACHINE_UPGRADE_RPC_TIMEOUT_MS
  );
  const machineAcpBinaryProgressListeners = new Map<
    string,
    Set<(message: MachineAcpBinaryProgressMessage) => void>
  >();
  const machineAcpBinaryProgressSnapshots = new Map<string, MachineAcpBinaryProgressMessage>();
  const machineAcpAuthenticationProgressListeners = new Map<
    string,
    Set<(message: MachineAcpAuthenticationProgressMessage) => void>
  >();
  const machineRpcClients = new Map<MachineId, LoroStreamsMachineRpcClient>();
  let machineRpcResponseDispatcher: LoroStreamsRpcResponseDispatcher | null = null;
  const machineProtocolCapabilitiesCache = new Map<MachineId, MachineProtocolCapabilities>();
  const machineProtocolCapabilitiesReads = new Map<
    MachineId,
    Promise<MachineProtocolCapabilities | undefined>
  >();
  const machineProtocolCapabilitiesEpoch = new Map<MachineId, number>();
  let e2eeCodeCollabV3Adapter: ReturnType<typeof createE2eeCodeCollabV3Adapter> | undefined;

  const invalidateMachineProtocolCapabilities = (machineId: MachineId): void => {
    machineProtocolCapabilitiesCache.delete(machineId);
    machineProtocolCapabilitiesReads.delete(machineId);
    machineProtocolCapabilitiesEpoch.set(
      machineId,
      (machineProtocolCapabilitiesEpoch.get(machineId) ?? 0) + 1
    );
    e2eeCodeCollabV3Adapter?.invalidateMachine(machineId);
  };

  const invalidateMachineProtocolCapabilitiesForDoc = (docId: string): void => {
    if (!docId.startsWith(MACHINE_DOC_PREFIX)) return;
    const machineId = docId.slice(MACHINE_DOC_PREFIX.length).trim();
    if (machineId) invalidateMachineProtocolCapabilities(machineId as MachineId);
  };

  const emitControlConnectionState = () => {
    if (disposePromise) {
      return;
    }

    const nextState = resolveControlConnectionState();

    if (!deps.onControlConnectionStateChange) {
      return;
    }

    if (nextState !== 'reconnecting') {
      clearReconnectingStatusTimer();
      reconnectingStatusVisible = false;
      deps.onControlConnectionStateChange(nextState);
      return;
    }

    if (reconnectingStatusVisible || reconnectingStatusTimer) {
      return;
    }

    reconnectingStatusTimer = setTimeout(() => {
      reconnectingStatusTimer = null;
      if (disposePromise || resolveControlConnectionState() !== 'reconnecting') {
        return;
      }
      reconnectingStatusVisible = true;
      deps.onControlConnectionStateChange?.('reconnecting');
    }, RECONNECTING_STATUS_DISPLAY_DELAY_MS);
  };

  // Chat responses use composite keys: `${sessionId}:${userTurnId}`
  const pendingSessionChatResponses = new Map<string, PendingSessionChatResponse>();

  const handleSessionCreateResponse = (message: SessionCreateResponse) => {
    const pending = pendingSessionCreateResponses.get(message.sessionId);
    if (pending) {
      clearTimeout(pending.timeoutId);
      pendingSessionCreateResponses.delete(message.sessionId);
      pending.resolve(message);
      return;
    }
    sessionCreateResponseCache.set(message.sessionId, message);
  };

  const handleSessionCancelResponse = (message: SessionCancelResponse) => {
    const pending = pendingSessionCancelResponses.get(message.sessionId);
    if (pending) {
      clearTimeout(pending.timeoutId);
      pendingSessionCancelResponses.delete(message.sessionId);
      pending.resolve(message);
    }
  };

  const handleSessionChatResponse = (message: SessionChatResponse) => {
    const key = `${message.sessionId}:${message.userTurnId}`;
    const pending = pendingSessionChatResponses.get(key);
    if (pending) {
      clearTimeout(pending.timeoutId);
      pendingSessionChatResponses.delete(key);
      pending.resolve(message);
    }
  };

  const handleMachineStatusResponse = (message: MachineStatusResponse) => {
    const pending = pendingMachineStatusResponses.get(message.machineId as MachineId);
    if (pending) {
      clearTimeout(pending.timeoutId);
      pendingMachineStatusResponses.delete(message.machineId as MachineId);
      pending.resolve(message);
    }
  };

  const getMachinePingPendingKey = (machineId: MachineId, requestId: string): string =>
    `${machineId}:${requestId}`;

  const handleMachinePingResponse = (message: MachinePingResponse) => {
    const key = getMachinePingPendingKey(message.machineId as MachineId, message.requestId);
    const pending = pendingMachinePingResponses.get(key);
    if (pending) {
      clearTimeout(pending.timeoutId);
      pendingMachinePingResponses.delete(key);
      pending.resolve(message);
    }
  };

  const getMachineLifecyclePendingKey = (machineId: MachineId, requestId: string): string =>
    `${machineId}:${requestId}`;

  const handleMachineRestartResponse = (message: MachineRestartResponse) =>
    machineRestartRegistry.handle(
      getMachineLifecyclePendingKey(message.machineId as MachineId, message.requestId),
      message
    );

  const handleMachineUpgradeResponse = (message: MachineUpgradeResponse) =>
    machineUpgradeRegistry.handle(
      getMachineLifecyclePendingKey(message.machineId as MachineId, message.requestId),
      message
    );

  const getMachineAcpBinaryPendingKey = (machineId: MachineId, agentType: string): string =>
    `${machineId}:${agentType}`;

  const getMachineAcpAuthenticationPendingKey = (machineId: MachineId, requestId: string): string =>
    `${machineId}:${requestId}`;

  const handleMachineAcpAuthenticateResponse = (message: MachineAcpAuthenticateResponse) =>
    machineAcpAuthenticateRegistry.handle(
      getMachineAcpAuthenticationPendingKey(message.machineId as MachineId, message.requestId),
      message
    );

  const handleMachineAcpAuthenticationProgress = (
    message: MachineAcpAuthenticationProgressMessage
  ) => {
    const listeners = machineAcpAuthenticationProgressListeners.get(
      getMachineAcpAuthenticationPendingKey(message.machineId as MachineId, message.requestId)
    );
    if (!listeners) return;
    for (const listener of Array.from(listeners)) {
      listener(message);
    }
  };

  const subscribeMachineAcpAuthenticationProgress = (
    machineId: MachineId,
    requestId: string,
    listener: (message: MachineAcpAuthenticationProgressMessage) => void
  ): (() => void) => {
    const key = getMachineAcpAuthenticationPendingKey(machineId, requestId);
    const listeners = machineAcpAuthenticationProgressListeners.get(key) ?? new Set();
    listeners.add(listener);
    machineAcpAuthenticationProgressListeners.set(key, listeners);
    return () => {
      const current = machineAcpAuthenticationProgressListeners.get(key);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        machineAcpAuthenticationProgressListeners.delete(key);
      }
    };
  };

  const handleMachineAcpBinaryStatusResponse = (message: MachineAcpBinaryStatusResponse) => {
    const update = message.status === 'not-installed' ? message.runtimeUpdate : undefined;
    const active =
      update && update.phase !== 'available' && update.phase !== 'failed'
        ? update.phase
        : undefined;
    handleMachineAcpBinaryProgress({
      type: 'machine/acp-binary-progress',
      machineId: message.machineId,
      agentType: message.agentType,
      status:
        !message.success || message.status === 'error'
          ? 'error'
          : message.status === 'not-applicable'
            ? 'installed'
            : (active ?? message.status),
      percent: active ? update?.percent : undefined,
      command: message.command,
      platformArch: message.platformArch,
      version: active ? update?.targetVersion : message.version,
      current: message.current,
      required: message.required,
      error: message.error,
    });
    machineAcpBinaryStatusRegistry.handle(
      getMachineAcpBinaryPendingKey(message.machineId as MachineId, message.agentType),
      message
    );
  };

  const handleMachineAcpBinaryInstallResponse = (message: MachineAcpBinaryInstallResponse) => {
    handleMachineAcpBinaryProgress({
      type: 'machine/acp-binary-progress',
      machineId: message.machineId,
      agentType: message.agentType,
      status: message.success ? 'installed' : 'error',
      command: message.command,
      version: message.version,
      error: message.error,
    });
    machineAcpBinaryInstallRegistry.handle(
      getMachineAcpBinaryPendingKey(message.machineId as MachineId, message.agentType),
      message
    );
  };

  function clearStaleConfigRuntimeProgress(
    machineId: MachineId,
    agentType: string,
    configId: AgentConfigId
  ): void {
    const key = getMachineAcpBinaryPendingKey(machineId, agentType);
    const snapshot = machineAcpBinaryProgressSnapshots.get(key);
    if (
      !snapshot ||
      snapshot.configId !== configId ||
      (snapshot.status !== 'downloading' &&
        snapshot.status !== 'verifying' &&
        snapshot.status !== 'extracting' &&
        snapshot.status !== 'publishing')
    ) {
      return;
    }
    machineAcpBinaryProgressSnapshots.delete(key);
    const listeners = machineAcpBinaryProgressListeners.get(key);
    if (!listeners) return;
    for (const listener of Array.from(listeners)) {
      listener({
        type: 'machine/acp-binary-progress',
        machineId,
        agentType,
        configId,
        status: 'not-installed',
      });
    }
  }

  function handleMachineAcpBinaryProgress(message: MachineAcpBinaryProgressMessage): void {
    // Model-option reading is progress of one refresh, not runtime install
    // state: only that refresh's caller shows it, through its own `onProgress`.
    if (message.status === 'reading-model-options') return;
    const key = getMachineAcpBinaryPendingKey(message.machineId as MachineId, message.agentType);
    machineAcpBinaryProgressSnapshots.set(key, message);
    const listeners = machineAcpBinaryProgressListeners.get(key);
    if (!listeners) return;
    for (const listener of Array.from(listeners)) {
      listener(message);
    }
  }

  const subscribeMachineAcpBinaryProgress = (
    machineId: MachineId,
    agentType: string,
    listener: (message: MachineAcpBinaryProgressMessage) => void
  ): (() => void) => {
    const key = getMachineAcpBinaryPendingKey(machineId, agentType);
    const listeners = machineAcpBinaryProgressListeners.get(key) ?? new Set();
    listeners.add(listener);
    machineAcpBinaryProgressListeners.set(key, listeners);
    return () => {
      const current = machineAcpBinaryProgressListeners.get(key);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        machineAcpBinaryProgressListeners.delete(key);
      }
    };
  };

  const getMachineAcpBinaryProgress = (
    machineId: MachineId,
    agentType: string
  ): MachineAcpBinaryProgressMessage | null =>
    machineAcpBinaryProgressSnapshots.get(getMachineAcpBinaryPendingKey(machineId, agentType)) ??
    null;

  const waitForSessionCreateResponse = (
    sessionId: SessionId,
    options: { timeoutMs?: number } = {}
  ): Promise<SessionCreateResponse | null> => {
    const cached = sessionCreateResponseCache.get(sessionId);
    if (cached) {
      sessionCreateResponseCache.delete(sessionId);
      return Promise.resolve(cached);
    }

    const existing = pendingSessionCreateResponses.get(sessionId);
    if (existing) {
      return existing.promise;
    }

    const timeoutMs = Math.max(0, options.timeoutMs ?? 10000);
    let resolve: (value: SessionCreateResponse | null) => void = () => {};
    const promise = new Promise<SessionCreateResponse | null>((nextResolve) => {
      resolve = nextResolve;
    });

    const timeoutId = setTimeout(() => {
      pendingSessionCreateResponses.delete(sessionId);
      resolve(null);
    }, timeoutMs);

    pendingSessionCreateResponses.set(sessionId, { promise, resolve, timeoutId });
    return promise;
  };

  const waitForSessionCancelResponse = (
    sessionId: SessionId,
    options: { timeoutMs?: number } = {}
  ): Promise<SessionCancelResponse | null> => {
    const existing = pendingSessionCancelResponses.get(sessionId);
    if (existing) {
      return existing.promise;
    }

    const timeoutMs = Math.max(0, options.timeoutMs ?? 10000);
    let resolve: (value: SessionCancelResponse | null) => void = () => {};
    const promise = new Promise<SessionCancelResponse | null>((nextResolve) => {
      resolve = nextResolve;
    });

    const timeoutId = setTimeout(() => {
      pendingSessionCancelResponses.delete(sessionId);
      resolve(null);
    }, timeoutMs);

    pendingSessionCancelResponses.set(sessionId, { promise, resolve, timeoutId });
    return promise;
  };

  /**
   * Wait for a session chat response.
   * @param sessionId - The session ID
   * @param userTurnId - The user message turn ID to correlate the response
   * @param options - Optional timeout configuration (default 3s)
   */
  const waitForSessionChatResponse = (
    sessionId: SessionId,
    userTurnId: string,
    options: { timeoutMs?: number } = {}
  ): Promise<SessionChatResponse | null> => {
    const key = `${sessionId}:${userTurnId}`;
    const existing = pendingSessionChatResponses.get(key);
    if (existing) {
      return existing.promise;
    }

    const timeoutMs = Math.max(0, options.timeoutMs ?? 3000);
    let resolve: (value: SessionChatResponse | null) => void = () => {};
    const promise = new Promise<SessionChatResponse | null>((nextResolve) => {
      resolve = nextResolve;
    });

    const timeoutId = setTimeout(() => {
      pendingSessionChatResponses.delete(key);
      resolve(null);
    }, timeoutMs);

    pendingSessionChatResponses.set(key, { promise, resolve, timeoutId });
    return promise;
  };

  /**
   * Wait for a machine status response.
   * @param machineId - The machine ID
   * @param options - Optional timeout configuration (default 30s)
   */
  const waitForMachineStatusResponse = (
    machineId: MachineId,
    options: { timeoutMs?: number } = {}
  ): Promise<MachineStatusResponse | null> => {
    const existing = pendingMachineStatusResponses.get(machineId);
    if (existing) {
      return existing.promise;
    }

    const timeoutMs = Math.max(0, options.timeoutMs ?? 30000);
    let resolve: (value: MachineStatusResponse | null) => void = () => {};
    const promise = new Promise<MachineStatusResponse | null>((nextResolve) => {
      resolve = nextResolve;
    });

    const timeoutId = setTimeout(() => {
      pendingMachineStatusResponses.delete(machineId);
      resolve(null);
    }, timeoutMs);

    pendingMachineStatusResponses.set(machineId, { promise, resolve, timeoutId });
    return promise;
  };

  const waitForMachinePingResponse = (
    machineId: MachineId,
    requestId: string,
    options: { timeoutMs?: number } = {}
  ): Promise<MachinePingResponse | null> => {
    const key = getMachinePingPendingKey(machineId, requestId);
    const existing = pendingMachinePingResponses.get(key);
    if (existing) {
      return existing.promise;
    }

    const timeoutMs = Math.max(0, options.timeoutMs ?? 30000);
    let resolve: (value: MachinePingResponse | null) => void = () => {};
    const promise = new Promise<MachinePingResponse | null>((nextResolve) => {
      resolve = nextResolve;
    });

    const timeoutId = setTimeout(() => {
      pendingMachinePingResponses.delete(key);
      resolve(null);
    }, timeoutMs);

    pendingMachinePingResponses.set(key, { promise, resolve, timeoutId });
    return promise;
  };

  const waitForMachineAcpBinaryStatusResponse = (
    machineId: MachineId,
    agentType: string,
    options: { timeoutMs?: number } = {}
  ): Promise<MachineAcpBinaryStatusResponse | null> =>
    machineAcpBinaryStatusRegistry.wait(
      getMachineAcpBinaryPendingKey(machineId, agentType),
      options.timeoutMs
    );

  const waitForMachineAcpAuthenticateResponse = (
    machineId: MachineId,
    requestId: string,
    options: { timeoutMs?: number } = {}
  ): Promise<MachineAcpAuthenticateResponse | null> =>
    machineAcpAuthenticateRegistry.wait(
      getMachineAcpAuthenticationPendingKey(machineId, requestId),
      options.timeoutMs
    );

  const waitForMachineAcpBinaryInstallResponse = (
    machineId: MachineId,
    agentType: string,
    options: { timeoutMs?: number } = {}
  ): Promise<MachineAcpBinaryInstallResponse | null> =>
    machineAcpBinaryInstallRegistry.wait(
      getMachineAcpBinaryPendingKey(machineId, agentType),
      options.timeoutMs
    );

  const waitForMachineRestartResponse = (
    machineId: MachineId,
    requestId: string,
    options: { timeoutMs?: number } = {}
  ): Promise<MachineRestartResponse | null> =>
    machineRestartRegistry.wait(
      getMachineLifecyclePendingKey(machineId, requestId),
      options.timeoutMs
    );

  const waitForMachineUpgradeResponse = (
    machineId: MachineId,
    requestId: string,
    options: { timeoutMs?: number } = {}
  ): Promise<MachineUpgradeResponse | null> =>
    machineUpgradeRegistry.wait(
      getMachineLifecyclePendingKey(machineId, requestId),
      options.timeoutMs
    );

  const docMetaRouteHandle = repo.watch(
    (event) => {
      if (event.kind !== 'doc-metadata') {
        return;
      }
      invalidateMachineProtocolCapabilitiesForDoc(event.docId);
      targetRouter.observeDocMeta(event.docId, event.patch);
      deps.onDocMetaPatch?.(event.docId, event.patch);
    },
    { kinds: ['doc-metadata'] }
  );
  watchHandles.push(docMetaRouteHandle);

  const validateControlMessage = (message: ClientToServer): boolean => {
    const validated = ClientToServerSchema.safeParse(message);
    if (validated.success) {
      return true;
    }

    console.error('createWorkspaceRuntime: invalid control message', {
      type: message.type,
      error: validated.error.flatten(),
    });

    if (import.meta.env.DEV) {
      throw validated.error;
    }
    return false;
  };

  type ControlResponseMessage =
    | SessionCreateResponse
    | SessionCancelResponse
    | SessionChatResponse
    | MachineStatusResponse
    | MachinePingResponse
    | MachineRestartResponse
    | MachineUpgradeResponse
    | MachineProviderRateLimitsRefreshResponse
    | MachineAcpCapabilitiesRefreshResponse
    | MachineAcpAuthenticateResponse
    | MachineAcpAuthenticationProgressMessage
    | MachineAcpBinaryStatusResponse
    | MachineAcpBinaryInstallResponse
    | MachineAcpBinaryProgressMessage;

  const handleControlMessage = (message: ControlResponseMessage) => {
    if (message.type === 'session/create_response') {
      handleSessionCreateResponse(message);
      return;
    }
    if (message.type === 'session/cancel_response') {
      handleSessionCancelResponse(message);
      return;
    }
    if (message.type === 'session/chat_response') {
      handleSessionChatResponse(message);
      return;
    }
    if (message.type === 'machine/status_response') {
      handleMachineStatusResponse(message);
      return;
    }
    if (message.type === 'machine/ping_response') {
      handleMachinePingResponse(message);
      return;
    }
    if (message.type === 'machine/restart_response') {
      handleMachineRestartResponse(message);
      return;
    }
    if (message.type === 'machine/upgrade_response') {
      handleMachineUpgradeResponse(message);
      return;
    }
    if (message.type === 'machine/acp-authenticate_response') {
      handleMachineAcpAuthenticateResponse(message);
      return;
    }
    if (message.type === 'machine/acp-authentication-progress') {
      handleMachineAcpAuthenticationProgress(message);
      return;
    }
    if (message.type === 'machine/acp-binary-status_response') {
      handleMachineAcpBinaryStatusResponse(message);
      return;
    }
    if (message.type === 'machine/acp-binary-install_response') {
      handleMachineAcpBinaryInstallResponse(message);
      return;
    }
    if (message.type === 'machine/acp-binary-progress') {
      handleMachineAcpBinaryProgress(message);
      return;
    }
  };

  type ClientLocalSessionControlRequest = Extract<
    ClientToServer,
    {
      type:
        | 'session/create'
        | 'session/chat'
        | 'session/cancel'
        | 'machine/status'
        | 'machine/ping'
        | 'machine/restart'
        | 'machine/upgrade'
        | 'machine/provider-rate-limits-refresh'
        | 'machine/acp-capabilities-refresh'
        | 'machine/acp-authenticate'
        | 'machine/acp-binary-status'
        | 'machine/acp-binary-install';
    }
  >;

  type MachineControlRequest = Extract<
    ClientLocalSessionControlRequest,
    {
      type:
        | 'machine/status'
        | 'machine/ping'
        | 'machine/restart'
        | 'machine/upgrade'
        | 'machine/acp-authenticate'
        | 'machine/acp-binary-status'
        | 'machine/acp-binary-install';
    }
  >;

  type LocalSessionControlDispatchResult =
    | { readonly handled: true }
    | { readonly handled: false; readonly error: string };

  type LocalSessionControlRequestResult =
    | { readonly ok: true; readonly responses: ControlResponseMessage[] }
    | { readonly ok: false; readonly error: string };

  const isMachineControlRequest = (message: ClientToServer): message is MachineControlRequest =>
    message.type === 'machine/status' ||
    message.type === 'machine/ping' ||
    message.type === 'machine/restart' ||
    message.type === 'machine/upgrade' ||
    message.type === 'machine/acp-authenticate' ||
    message.type === 'machine/acp-binary-status' ||
    message.type === 'machine/acp-binary-install';

  const isLocalSessionControlRequest = (
    message: ClientToServer
  ): message is ClientLocalSessionControlRequest =>
    message.type === 'session/create' ||
    message.type === 'session/chat' ||
    message.type === 'session/cancel' ||
    message.type === 'machine/status' ||
    message.type === 'machine/ping' ||
    message.type === 'machine/restart' ||
    message.type === 'machine/upgrade' ||
    message.type === 'machine/provider-rate-limits-refresh' ||
    message.type === 'machine/acp-capabilities-refresh' ||
    message.type === 'machine/acp-authenticate' ||
    message.type === 'machine/acp-binary-status' ||
    message.type === 'machine/acp-binary-install';

  const getMachineRpcResponseDispatcher = (
    streamClient: LoroStreamsJsonStreamClient
  ): LoroStreamsRpcResponseDispatcher => {
    if (!machineRpcResponseDispatcher) {
      machineRpcResponseDispatcher = new LoroStreamsRpcResponseDispatcher({
        workspaceId,
        streamClient,
        retentionSeconds: LORO_STREAMS_RPC_RETENTION_SECONDS,
        logLabel: workspaceId,
        // SSE-first: long-poll pays a GET plus an uncacheable CORS preflight per
        // cycle on this always-on stream. The policy falls back to long-poll for
        // unsupported/persistently-broken SSE, which is what makes SSE safe here
        // (cf80d2c12 pinned long-poll because `auto` only downgrades on an
        // explicit "SSE unsupported" 400). `VITE_LORO_STREAMS_RPC_LIVE_MODE`
        // pins a transport and disables the policy.
        // Switches are traced through the dispatcher below as
        // `machine rpc live transport changed`.
        liveModePolicy: new LoroStreamsLiveModePolicy({
          pin: resolveMachineRpcLiveTransportPin(),
        }),
        trace: logCodeCollabDebug,
      });
    }
    return machineRpcResponseDispatcher;
  };

  const ensureStreamsTokenProvider = (): LoroStreamsTokenProviderLegacy => {
    if (disposePromise) throw new Error('Runtime disposed');
    if (!streamsTokenProvider) {
      const controller = new AbortController();
      streamsTokenAbort = controller;
      streamsTokenProvider = deps.e2ee
        ? deps.e2ee.createTokenProvider(controller.signal)
        : createLoroStreamsTokenProviderLegacy({
            endpoint: buildLoroStreamsTokenEndpoint(import.meta.env.VITE_CONVEX_SITE_URL),
            workspaceId,
            authToken: () => authToken,
            fetchImpl: (input, init) =>
              fetch(input, {
                ...init,
                signal: init?.signal
                  ? AbortSignal.any([controller.signal, init.signal])
                  : controller.signal,
              }),
            onEvent: logTokenProviderEvent,
          });
      const createdProvider = streamsTokenProvider;
      const rawAuthCallback = createdProvider.createAuthCallback();
      streamsTokenAuthCallback = async (context, signal) => {
        const token = await rawAuthCallback(context, signal);
        if (token && createdProvider === streamsTokenProvider) {
          lastStreamsToken = token;
        }
        return token;
      };
      streamsWebSocketAuth = createLoroStreamsWebSocketAuth(streamsTokenAuthCallback);
    }
    return streamsTokenProvider;
  };

  const prepareStreamsAccess = async (): Promise<{
    provider: LoroStreamsTokenProviderLegacy;
    streamsBaseUrl: string;
  }> => {
    await waitForContentAdmission();
    if (!cloudPlaneEnabled) {
      throw new Error('Streams RPC is disabled in local-only sync mode');
    }
    if (!authToken) {
      throw new Error('Streams RPC client not ready: missing auth token');
    }
    const provider = ensureStreamsTokenProvider();
    lastStreamsToken = await provider.getToken();
    if (disposePromise || provider !== streamsTokenProvider) {
      throw new SupersededAttachError();
    }
    const streamsBaseUrl = getStreamsBaseUrlForProvider(provider);
    transportStreamsBaseUrl = streamsBaseUrl;
    return { provider, streamsBaseUrl };
  };

  const getWorkspaceStreamsGrant = async (options?: {
    forceRefresh?: boolean;
    previousToken?: string;
    signal?: AbortSignal;
    write?: boolean;
  }): Promise<{
    token: string;
    gatewayBaseUrl: string;
    bucketId?: string;
    shardHostSuffix?: string;
  }> => {
    await waitForContentAdmission(options?.signal);
    switch (streamsPlane.kind) {
      case 'local-only':
        throw new Error('Streams access is disabled in local-only sync mode');
      case 'app-server':
        throw new Error('app_server_owns_streams');
      case 'renderer-streams':
        break;
    }
    const readGrantToken = async (provider: LoroStreamsTokenProviderLegacy): Promise<string> => {
      if (!options?.forceRefresh) {
        const token = await provider.getToken(options?.signal);
        if (provider === streamsTokenProvider) lastStreamsToken = token;
        return token;
      }
      const auth =
        provider === streamsTokenProvider && streamsTokenAuthCallback
          ? streamsTokenAuthCallback
          : provider.createAuthCallback();
      const priorToken =
        options.previousToken ?? (provider === streamsTokenProvider ? lastStreamsToken : undefined);
      const token = await auth(
        {
          reason: 'unauthorized',
          ...(priorToken !== undefined ? { previousToken: priorToken } : {}),
        },
        options?.signal
      );
      if (!token) throw new Error('Loro Streams token unavailable');
      if (provider === streamsTokenProvider) lastStreamsToken = token;
      return token;
    };
    if (protectedContent) {
      const initialBucketId = deps.e2ee?.bucketId();
      if (initialBucketId === LORO_STREAMS_BUCKET_ID)
        throw new Error('e2ee_content_bucket_unavailable');
      if (options?.write && deps.e2ee?.codeCollabRole?.get() !== 'write')
        throw new Error('e2ee_shortcuts_read_only');
      const provider = ensureStreamsTokenProvider();
      const token = await readGrantToken(provider);
      const bucketId = deps.e2ee?.bucketId();
      if (
        disposePromise ||
        provider !== streamsTokenProvider ||
        (initialBucketId && bucketId !== initialBucketId)
      )
        throw new SupersededAttachError();
      if (!bucketId || bucketId === LORO_STREAMS_BUCKET_ID)
        throw new Error('e2ee_content_bucket_unavailable');
      if (options?.write && deps.e2ee?.codeCollabRole?.get() !== 'write')
        throw new Error('e2ee_shortcuts_read_only');
      return {
        token,
        bucketId,
        gatewayBaseUrl: getStreamsBaseUrlForProvider(provider),
        shardHostSuffix: getStreamsShardHostSuffixForProvider(provider),
      };
    }
    requirePlaintextWorkspaceStreamsContent(deps.content);
    if (!authToken && !authTokenResolved) {
      await waitForInitialAuthToken(options?.signal);
    }
    if (disposePromise) {
      throw new SupersededAttachError();
    }
    if (!authToken) {
      throw new Error('Streams access not ready: missing auth token');
    }
    const provider = ensureStreamsTokenProvider();
    let token: string;
    try {
      token = await readGrantToken(provider);
    } catch (error) {
      if (disposePromise || !authToken || provider !== streamsTokenProvider) {
        throw new SupersededAttachError();
      }
      throw error;
    }
    if (disposePromise || !authToken || provider !== streamsTokenProvider) {
      throw new SupersededAttachError();
    }
    const gatewayBaseUrl = transportStreamsBaseUrl ?? getStreamsBaseUrlForProvider(provider);
    return {
      token,
      gatewayBaseUrl,
      shardHostSuffix: getStreamsShardHostSuffixForProvider(provider),
    };
  };

  const workspaceStreamsWebSocketAuth: NonNullable<LoroStreamsWebSocketOptions['auth']> = async (
    context
  ) => {
    await waitForContentAdmission();
    if (!cloudPlaneEnabled) {
      throw new Error('Streams access is disabled in local-only sync mode');
    }
    if (!protectedContent && !authToken) {
      throw new Error('Streams access not ready: missing auth token');
    }
    const provider = ensureStreamsTokenProvider();
    try {
      return await streamsWebSocketAuth!(context);
    } catch (error) {
      if (
        disposePromise ||
        (!protectedContent && !authToken) ||
        provider !== streamsTokenProvider
      ) {
        throw new SupersededAttachError();
      }
      throw error;
    }
  };

  const prewarmMachineRpcDispatcher = (client: LoroStreamsJsonStreamClient): void => {
    // Pre-warm the shared RPC response dispatcher (create/join of the
    // response stream) so the first machine RPC of the session doesn't pay
    // those round-trips on its critical path. This is RPC-only: it never
    // attaches a durable StreamsTransportAdapter to the renderer repo.
    void (async () => {
      try {
        await getMachineRpcResponseDispatcher(client).start();
      } catch (error) {
        console.warn('Failed to pre-warm machine RPC response dispatcher', {
          workspaceId,
          error,
        });
      }
    })();
  };

  const createMachineRpcJsonStreamClient = (
    provider: LoroStreamsTokenProviderLegacy,
    streamsBaseUrl: string
  ): LoroStreamsJsonStreamClient => {
    requireWorkspaceFeature({ mode: protectedContent ? 'protected' : 'plaintext' }, 'rpc');
    if (!jsonStreamClient) {
      const authCallback =
        provider === streamsTokenProvider && streamsTokenAuthCallback
          ? streamsTokenAuthCallback
          : provider.createAuthCallback();
      jsonStreamClient = createLoroStreamsJsonStreamClient({
        host: rendererStreamsHost(),
        bucketId: LORO_STREAMS_BUCKET_ID,
        getToken: async () => await provider.getToken(),
        auth: authCallback,
        getBaseUrl: () => getStreamsBaseUrlForProvider(provider),
        ...loroStreamsWebSocketOptions(
          streamsWebSocketEnabled,
          streamsBaseUrl,
          wsAuthPoolKey,
          streamsWebSocketEnabled ? workspaceStreamsWebSocketAuth : undefined
        ),
        // The live transport for the RPC response stream is chosen per read by
        // the dispatcher's `LoroStreamsLiveModePolicy`, not by this static
        // default. The client's idle watchdog (see `liveIdleTimeoutMs`) still
        // makes an SSE stall self-heal instead of hanging.
        shardUrls: getLoroStreamsShardUrls(
          streamsBaseUrl,
          getStreamsShardHostSuffixForProvider(provider)
        ),
      });
      prewarmMachineRpcDispatcher(jsonStreamClient);
    }
    return jsonStreamClient;
  };

  const ensureMachineRpcStreamsClient = async (): Promise<LoroStreamsJsonStreamClient> => {
    if (jsonStreamClient) {
      return jsonStreamClient;
    }
    if (machineRpcStreamsClientReady) {
      return await machineRpcStreamsClientReady;
    }

    const ready = (async () => {
      switch (streamsPlane.kind) {
        case 'local-only':
          throw new Error('Streams RPC is disabled in local-only sync mode');
        case 'app-server':
          if (!protectedContent) {
            await waitForContentAdmission();
            if (!jsonStreamClient) {
              jsonStreamClient = createAppServerPlaintextRpcClient(
                streamsPlane.bridge,
                workspaceId
              );
              prewarmMachineRpcDispatcher(jsonStreamClient);
            }
            return jsonStreamClient;
          }
          break;
        case 'renderer-streams':
          break;
      }
      const { provider, streamsBaseUrl } = await prepareStreamsAccess();
      return createMachineRpcJsonStreamClient(provider, streamsBaseUrl);
    })();
    machineRpcStreamsClientReady = ready;
    try {
      return await ready;
    } catch (error) {
      if (machineRpcStreamsClientReady === ready) {
        machineRpcStreamsClientReady = null;
      }
      throw error;
    }
  };

  const waitForMachineRpcTransportReady = async (): Promise<LoroStreamsJsonStreamClient> =>
    await withTimeout(
      ensureMachineRpcStreamsClient(),
      MACHINE_RPC_TRANSPORT_READY_TIMEOUT_MS,
      `Streams RPC client not ready after ${MACHINE_RPC_TRANSPORT_READY_TIMEOUT_MS}ms`
    );

  let encryptedDispatch:
    | ReturnType<typeof import('./encrypted-dispatch-legacy').createEncryptedDispatchLegacy>
    | ReturnType<typeof createAppServerEncryptedDispatch>
    | undefined;
  const ensureAppServerEncryptedDispatch = () => {
    if (streamsPlane.kind !== 'app-server') {
      throw new Error('e2ee_rpc_unavailable');
    }
    const native = deps.e2ee;
    if (!native?.prepareDispatch || !native.acceptDispatchResponse) {
      throw new Error('e2ee_rpc_unavailable');
    }
    encryptedDispatch ??= createAppServerEncryptedDispatch({
      bridge: streamsPlane.bridge,
      workspaceId,
      prepare: native.prepareDispatch,
      prepareFeature: native.prepareFeatureRpc,
      acceptFeature: native.acceptFeatureRpcResponse,
    });
    return encryptedDispatch;
  };
  const getOrCreateEncryptedDispatch = (
    createEncryptedDispatchLegacy: typeof import('./encrypted-dispatch-legacy').createEncryptedDispatchLegacy
  ) => {
    const native = deps.e2ee;
    if (!native?.prepareDispatch || !native.acceptDispatchResponse)
      throw new Error('e2ee_rpc_unavailable');
    if (!encryptedDispatch) {
      if (streamsPlane.kind === 'app-server') {
        return ensureAppServerEncryptedDispatch();
      }
      let dispatchRpcToken:
        | ReturnType<NonNullable<typeof deps.e2ee>['createRpcTokenProvider']>
        | undefined;
      encryptedDispatch = createEncryptedDispatchLegacy({
        workspaceId,
        prepare: native.prepareDispatch,
        accept: native.acceptDispatchResponse,
        prepareFeature: native.prepareFeatureRpc,
        acceptFeature: native.acceptFeatureRpcResponse,
        ...(native.admitSend ? { admitSend: native.admitSend } : {}),
        ...(native.irohReady && native.irohCall
          ? { iroh: { ready: native.irohReady, call: native.irohCall, path: native.irohPath } }
          : {}),
        closeClient: async () => {
          await dispatchRpcToken?.close();
          dispatchRpcToken = undefined;
        },
        client: async (signal) => {
          if (!native.createRpcTokenProvider) throw new Error('e2ee_rpc_unavailable');
          const provider = (dispatchRpcToken ??= native.createRpcTokenProvider(signal));
          const authCallback = provider.createAuthCallback();
          await authCallback({ reason: 'request' });
          const streamsBaseUrl = getStreamsBaseUrlForProvider(provider);
          const bucketId = native.bucketId();
          if (!bucketId || bucketId === LORO_STREAMS_BUCKET_ID)
            throw new Error('e2ee_content_configuration');
          const signingPublicKey = deps.e2eeLocalIdentity?.signingPublicKey;
          const rpcWsEnabled = streamsWebSocketEnabled && Boolean(signingPublicKey);
          const rpcWsAuthPoolKey = `${wsAuthPoolKey}:e2ee-rpc:${signingPublicKey}`;
          return createLoroStreamsJsonStreamClient({
            host: rendererStreamsHost(),
            bucketId,
            baseUrl: streamsBaseUrl,
            getBaseUrl: () => getStreamsBaseUrlForProvider(provider),
            getToken: () => provider.getToken(),
            auth: authCallback,
            ...loroStreamsWebSocketOptions(
              rpcWsEnabled,
              streamsBaseUrl,
              rpcWsAuthPoolKey,
              rpcWsEnabled ? createLoroStreamsWebSocketAuth(authCallback) : undefined
            ),
            shardUrls: getLoroStreamsShardUrls(
              streamsBaseUrl,
              getStreamsShardHostSuffixForProvider(provider)
            ),
            fetchImpl: (url, init) => {
              let isWsProbe = false;
              try {
                isWsProbe = /\/ds\/ws$/u.test(new URL(url).pathname);
              } catch {
                isWsProbe = false;
              }
              return fetch(url, {
                ...init,
                ...(isWsProbe
                  ? {}
                  : { signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal }),
              });
            },
          });
        },
      });
    }
    return encryptedDispatch;
  };
  const ensureEncryptedRpc = async () => {
    if (disposePromise) throw new Error('Runtime disposed');
    if (!encryptedDispatch) {
      if (streamsPlane.kind === 'app-server') {
        return ensureAppServerEncryptedDispatch();
      }
      const { createEncryptedDispatchLegacy } = await import('./encrypted-dispatch-legacy');
      if (disposePromise) throw new Error('Runtime disposed');
      return getOrCreateEncryptedDispatch(createEncryptedDispatchLegacy);
    }
    return encryptedDispatch;
  };
  const warmEncryptedRpc = (targetGeneration?: number): void => {
    if (
      disposePromise ||
      !encryptedRpcWarmEnabled ||
      streamsPlane.kind === 'local-only' ||
      !authToken
    ) {
      return;
    }
    const requesterDevice = deps.e2eeLocalIdentity?.signingPublicKey;
    const requesterDeviceId = deps.e2eeDeviceId;
    if (
      !requesterDevice ||
      !/^[0-9a-f]{64}$/.test(requesterDevice) ||
      !requesterDeviceId ||
      !/^[0-9a-f]{64}$/.test(requesterDeviceId)
    )
      return;
    const generation = targetGeneration ?? webAttachGeneration;
    const isCurrent = () =>
      !disposePromise && Boolean(authToken) && generation === webAttachGeneration;
    void (async () => {
      try {
        const dispatch = await ensureEncryptedRpc();
        if (!isCurrent()) return;
        await dispatch.warm(requesterDevice, requesterDeviceId);
      } catch (error) {
        if (isCurrent()) {
          console.warn('Failed to pre-warm encrypted machine RPC channel', {
            workspaceId,
            error,
          });
        }
      }
    })();
  };
  const prepareEncryptedDispatch =
    protectedDispatchAvailable && deps.e2ee?.prepareDispatch && deps.e2ee.acceptDispatchResponse
      ? async (machineId: string, input: import('@lody/shared/e2ee-rpc').E2eeDispatchInput) =>
          (await ensureEncryptedRpc()).prepare(machineId, input)
      : undefined;

  const getMachineRpcClient = async (
    machineId: MachineId
  ): Promise<LoroStreamsMachineRpcClient> => {
    await waitForContentAdmission();
    if (protectedContent) {
      if (
        !protectedRpcAvailable ||
        !deps.e2ee?.prepareFeatureRpc ||
        !deps.e2ee.acceptFeatureRpcResponse ||
        (streamsPlane.kind !== 'app-server' && !deps.e2ee.createRpcTokenProvider)
      )
        throw new Error('e2ee_rpc_unavailable');
      const existing = machineRpcClients.get(machineId);
      if (existing) return existing;
      const next = new LoroStreamsMachineRpcClient({
        workspaceId,
        machineId,
        encryptedQuery: async (method, params, timeoutMs) =>
          (await ensureEncryptedRpc()).query(machineId, method, params, timeoutMs, async () =>
            machineSupportsProtocolCapability(
              { protocolCapabilities: await getMachineProtocolCapabilities(machineId) },
              MACHINE_PROTOCOL_CAPABILITIES.e2eeRemoteControl
            )
          ),
      });
      machineRpcClients.set(machineId, next);
      return next;
    }
    requireWorkspaceFeature({ mode: protectedContent ? 'protected' : 'plaintext' }, 'rpc');
    const streamClient = await waitForMachineRpcTransportReady();
    const responseDispatcher = getMachineRpcResponseDispatcher(streamClient);

    const existing = machineRpcClients.get(machineId);
    if (existing) {
      try {
        await existing.start();
        return existing;
      } catch (error) {
        machineRpcClients.delete(machineId);
        existing.stop();
        throw error;
      }
    }

    const next = new LoroStreamsMachineRpcClient({
      workspaceId,
      machineId,
      streamClient,
      responseDispatcher,
      retentionSeconds: LORO_STREAMS_RPC_RETENTION_SECONDS,
      now: getServerNow,
      trace: logCodeCollabDebug,
    });
    machineRpcClients.set(machineId, next);
    try {
      await next.start();
      return next;
    } catch (error) {
      machineRpcClients.delete(machineId);
      next.stop();
      throw error;
    }
  };

  const waitForMachineRouteIfNeeded = async (machineId: MachineId): Promise<void> => {
    if (!electronLocalDataPlane || targetRouter.getPlaneForMachine(machineId) !== null) {
      return;
    }
    try {
      await targetRouter.resolvePlaneForMachine(machineId, {
        timeoutMs: LOCAL_MACHINE_ID_READY_TIMEOUT_MS,
      });
    } catch {
      // Preserve the existing bounded fallback to cloud RPC when the Electron
      // host has not published its identity yet.
    }
  };

  const requestEncryptedFeatureViaRuntime = protectedRpcAvailable
    ? async (
        request: import('@lody/shared/local-machine-rpc').LocalMachineRpcRequest,
        options?: import('./workspace-machine-rpc-facade').EncryptedFeatureRequestOptions
      ) => (await ensureEncryptedRpc()).requestFeature(request, options)
    : undefined;

  const streamsV3 =
    cloudPlaneEnabled &&
    deps.content.mode === 'plaintext' &&
    deps.accountId &&
    deps.streamsReadAccess &&
    import.meta.env.VITE_CONVEX_SITE_URL?.startsWith('https://') &&
    globalThis.crypto?.subtle &&
    typeof globalThis.crypto.randomUUID === 'function'
      ? createStreamsCodeCollabV3ReadAdapter({
          ...deps.streamsReadAccess,
          accountId: deps.accountId,
          workspaceId,
          tokenEndpoint: buildLoroStreamsTokenEndpoint(import.meta.env.VITE_CONVEX_SITE_URL),
          signal: egressAbort.signal,
          getClient: getMachineRpcClient,
          now: getServerNow,
        })
      : undefined;
  e2eeCodeCollabV3Adapter =
    protectedRpcAvailable && requestEncryptedFeatureViaRuntime
      ? createE2eeCodeCollabV3Adapter({
          canWrite: () => deps.e2ee?.codeCollabRole?.get() === 'write',
          workspaceId,
          getMemberRole: () => deps.e2ee?.memberRole?.get() ?? null,
          requestEncryptedFeature: requestEncryptedFeatureViaRuntime,
          readMachineMeta: async (machineId) => {
            const entry = await repo.getDocMeta(getMachineRoomId(machineId));
            return entry?.meta as Partial<MachineMeta> | undefined;
          },
        })
      : undefined;

  if (e2eeCodeCollabV3Adapter && deps.e2ee?.memberRole) {
    watchHandles.push({
      unsubscribe: deps.e2ee.memberRole.subscribe(() => {
        e2eeCodeCollabV3Adapter.clear();
      }),
    });
  }

  const signBotOwnerProof =
    cloudPlaneEnabled &&
    deps.content.mode === 'plaintext' &&
    import.meta.env.VITE_CONVEX_SITE_URL?.startsWith('https://') &&
    globalThis.crypto?.subtle &&
    typeof globalThis.crypto.randomUUID === 'function'
      ? createBotOwnerProofSigner({
          workspaceId,
          signal: egressAbort.signal,
          getLoginToken: () => authToken,
          issueIdentity: (input, loginToken, signal) =>
            issueStreamsRpcIdentity(
              buildLoroStreamsTokenEndpoint(import.meta.env.VITE_CONVEX_SITE_URL),
              loginToken,
              input,
              signal
            ),
          now: getServerNow,
        })
      : undefined;

  const {
    requestSessionAutomationControl,
    requestSessionInteractions,
    requestSessionLiveStatus,
    requestSessionCancel,
    requestSessionQueueOperation,
    requestSessionSteer,
    requestSessionGoal,
    requestSessionTerminate,
    requestSessionFork,
    requestSessionGenerateTitle,
    requestSessionEditAndResend,
    requestSessionDispatchTurn,
    requestFilePreview,
    requestFileDownloadChunk,
    requestLocalCodeCollabFileIndex,
    requestLocalCodeCollabV3Context,
    requestLocalCodeCollabV3Query,
    requestLocalCodeCollabV3Read,
    requestLocalCodeCollabV3Diff,
    requestLocalCodeCollabV3DiffRead,
    requestLocalCodeCollabV3Save,
    requestCodeCollabV3Context,
    requestCodeCollabV3Query,
    requestCodeCollabV3Read,
    requestCodeCollabV3Diff,
    requestCodeCollabV3DiffRead,
    requestCodeCollabV3Save,
    requestCodeCollabOpenText,
    requestCodeCollabRefreshText,
    requestCodeCollabSaveText,
    getDiffBlobTransportOptions,
    requestCodeCollabOpenDiffManifest,
    requestCodeCollabReadBlob,
    requestCodeCollabOpenCurrentDiff,
    requestCodeCollabOpenAllChangesDiff,
    requestCodeCollabOpenTurnDiff,
    requestCodeCollabInitDirectory,
    requestCodeCollabSearchFiles,
    requestCodeCollabListDir,
    requestCodeCollabCheckPaths,
    requestCodeCollabLspDefinition,
    requestCodeCollabLspReferences,
    requestSessionPreviewCreate,
    requestSessionPreviewEndpointAcquire,
    requestSessionPreviewEndpointRelease,
    requestSessionPreviewRevoke,
    requestSessionPreviewStatus,
    requestIosSimulatorControl,
    requestAndroidEmulatorControl,
    requestLocalProjectGitState,
    requestLocalProjectBranches,
    requestProjectProbeLocalMember,
    requestLocalProjectControl,
    requestMachineBugReport,
    requestLocalMcpTools,
    requestLocalMcpAuthentication,
    requestLocalSorbetCredentials,
    requestLocalSorbetProviders,
    requestLocalSorbetHostSettings,
    requestLocalSorbetPlugins,
    requestMemoryProvider,
    requestMemoryRepo,
    requestMachineGitHostControl,
    requestMachineBotTriggers,
    requestMachineBotRequests,
    requestMachineAgentConfig,
    requestMachinePiExtensions,
    requestPlugin,
  } = createWorkspaceMachineRpcFacade({
    waitForContentAdmission,
    getSessionToken: () => authToken,
    ...(signBotOwnerProof ? { signBotOwnerProof } : {}),
    desktopSessionControl:
      !protectedContent && syncMode !== 'local' && isElectronRenderer()
        ? getIpcServices()?.sessionControl.remote
        : undefined,
    ...(protectedContent ? { isLocalControlMachine } : {}),
    getMachineProtocolCapabilities,
    workspaceId,
    targetRouter,
    getMachineRpcClient,
    ...(protectedContent
      ? {
          protectedContent: true,
          protectedCodeCollabRole: () => deps.e2ee?.codeCollabRole?.get() ?? 'read',
        }
      : {}),
    ...(streamsV3 ? { codeCollabV3Remote: { streams: streamsV3.adapter } } : {}),
    ...(protectedRpcAvailable && requestEncryptedFeatureViaRuntime
      ? {
          requestEncryptedFeature: requestEncryptedFeatureViaRuntime,
          ...(e2eeCodeCollabV3Adapter
            ? { codeCollabV3Remote: { e2ee: e2eeCodeCollabV3Adapter } }
            : {}),
        }
      : {}),
  });

  /**
   * Protocol capabilities the target daemon advertised, from its machine doc meta.
   * Absent meta means "unsupported", which is the only safe reading: a daemon that
   * has not published a capability may be an older build that parses requests
   * strictly.
   */
  async function getMachineProtocolCapabilities(
    machineId: MachineId
  ): Promise<MachineProtocolCapabilities | undefined> {
    if (machineProtocolCapabilitiesCache.has(machineId)) {
      return machineProtocolCapabilitiesCache.get(machineId);
    }

    const existingRead = machineProtocolCapabilitiesReads.get(machineId);
    if (existingRead) return await existingRead;

    const epoch = machineProtocolCapabilitiesEpoch.get(machineId) ?? 0;
    const read = (async () => {
      const entry = await repo.getDocMeta(getMachineRoomId(machineId));
      const capabilities = (entry?.meta as Partial<MachineMeta> | undefined)?.protocolCapabilities;
      if (
        capabilities !== undefined &&
        (machineProtocolCapabilitiesEpoch.get(machineId) ?? 0) === epoch
      ) {
        machineProtocolCapabilitiesCache.set(machineId, capabilities);
      }
      return capabilities;
    })();
    machineProtocolCapabilitiesReads.set(machineId, read);
    try {
      return await read;
    } finally {
      if (machineProtocolCapabilitiesReads.get(machineId) === read) {
        machineProtocolCapabilitiesReads.delete(machineId);
      }
    }
  }

  const dispatchMachineStatusViaRpc = async (
    message: Extract<ClientToServer, { type: 'machine/status' }>
  ): Promise<void> => {
    try {
      const client = await getMachineRpcClient(message.machineId);
      const response = await client.requestMachineStatus({
        timeoutMs: 30000,
        includeDisk: message.includeDisk,
        includeDaemonUpdate: message.includeDaemonUpdate,
      });
      handleMachineStatusResponse(
        response ?? {
          type: 'machine/status_response',
          machineId: message.machineId,
          success: false,
          error: 'timeout: Machine status request timed out',
        }
      );
    } catch (error) {
      handleMachineStatusResponse({
        type: 'machine/status_response',
        machineId: message.machineId,
        success: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const dispatchMachinePingViaRpc = async (
    message: Extract<ClientToServer, { type: 'machine/ping' }>
  ): Promise<void> => {
    try {
      const client = await getMachineRpcClient(message.machineId);
      const response = await client.requestMachinePing({
        requestId: message.requestId,
        timeoutMs: 30000,
      });
      handleMachinePingResponse(
        response ?? {
          type: 'machine/ping_response',
          machineId: message.machineId,
          requestId: message.requestId,
          success: false,
          error: 'timeout: Machine ping request timed out',
        }
      );
    } catch (error) {
      handleMachinePingResponse({
        type: 'machine/ping_response',
        machineId: message.machineId,
        requestId: message.requestId,
        success: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const dispatchMachineRestartViaRpc = async (
    message: Extract<ClientToServer, { type: 'machine/restart' }>
  ): Promise<void> => {
    try {
      const client = await getMachineRpcClient(message.machineId);
      const response = await client.requestMachineRestart({
        ...(message.restoreMachineId ? { restoreMachineId: message.restoreMachineId } : {}),
        requesterUserId: message.requesterUserId,
        requestToken: message.requestToken,
        requestId: message.requestId,
        timeoutMs: MACHINE_RESTART_RPC_TIMEOUT_MS,
      });
      handleMachineRestartResponse(
        response ?? {
          type: 'machine/restart_response',
          machineId: message.machineId,
          requestId: message.requestId,
          success: false,
          accepted: false,
          disposition: 'error',
          error: 'timeout: Machine restart request timed out',
        }
      );
    } catch (error) {
      handleMachineRestartResponse({
        type: 'machine/restart_response',
        machineId: message.machineId,
        requestId: message.requestId,
        success: false,
        accepted: false,
        disposition: 'error',
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const dispatchMachineUpgradeViaRpc = async (
    message: Extract<ClientToServer, { type: 'machine/upgrade' }>
  ): Promise<void> => {
    try {
      const client = await getMachineRpcClient(message.machineId);
      const response = await client.requestMachineUpgrade({
        requesterUserId: message.requesterUserId,
        requestToken: message.requestToken,
        requestId: message.requestId,
        targetVersion: message.targetVersion,
        upgrade: message.upgrade,
        timeoutMs: MACHINE_UPGRADE_RPC_TIMEOUT_MS,
      });
      handleMachineUpgradeResponse(
        response ?? {
          type: 'machine/upgrade_response',
          machineId: message.machineId,
          requestId: message.requestId,
          success: false,
          accepted: false,
          disposition: 'error',
          targetVersion: message.targetVersion,
          error: 'timeout: Machine upgrade request timed out',
        }
      );
    } catch (error) {
      handleMachineUpgradeResponse({
        type: 'machine/upgrade_response',
        machineId: message.machineId,
        requestId: message.requestId,
        success: false,
        accepted: false,
        disposition: 'error',
        targetVersion: message.targetVersion,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const quotaRefreshes = new Map<string, Promise<boolean>>();
  const requestProviderRateLimitsRefresh = (
    machineId: MachineId,
    configId: AgentConfigId
  ): Promise<boolean> => {
    const key = `${machineId}/${configId}`;
    const pending = quotaRefreshes.get(key);
    if (pending) return pending;
    const request = (async () => {
      await waitForMachineRouteIfNeeded(machineId);
      if (disposePromise) return false;
      const capabilities = await getMachineProtocolCapabilities(machineId);
      if ((capabilities?.providerRateLimitsRefresh ?? 0) < 1) return false;
      const message = {
        type: 'machine/provider-rate-limits-refresh' as const,
        machineId,
        workspaceId,
        configId,
      };
      let success = false;
      if (targetRouter.getPlaneForMachine(machineId) === 'local') {
        if (!canUseLocalSessionControl(message)) return false;
        const result = await requestLocalSessionControl(message);
        success =
          result.ok &&
          result.responses.some(
            (response) =>
              response.type === 'machine/provider-rate-limits-refresh_response' &&
              response.machineId === machineId &&
              response.configId === configId &&
              response.success
          );
      } else if (cloudPlaneEnabled) {
        const result = await (
          await getMachineRpcClient(machineId)
        ).requestMachineProviderRateLimitsRefresh(configId);
        success = result?.machineId === machineId && result.configId === configId && result.success;
      }
      if (success && !disposePromise) await resyncMachineFlockRows(machineFlockRuntime, machineId);
      return success;
    })()
      .catch(() => false)
      .finally(() => quotaRefreshes.delete(key));
    quotaRefreshes.set(key, request);
    return request;
  };

  const encryptedAcpStarts = new Map<string, AbortController>();
  const encryptedAcpActive = new Set<{ cancel: (signal?: AbortSignal) => Promise<void> }>();
  let encryptedAcpCloseCancellation = false;
  const encryptedAcpEarlyCancels = new Map<string, ReturnType<typeof setTimeout>>();
  let encryptedAcpCancelOverflow: ReturnType<typeof setTimeout> | undefined;
  const encryptedAcpOperations = new Map<
    string,
    { cancel: () => Promise<void>; submit: (id: string, input: unknown) => Promise<void> }
  >();
  const encryptedAcpKey = (machineId: string, requestId: string) =>
    JSON.stringify([machineId, requestId]);
  const startEncryptedAcp = async (args: {
    machineId: MachineId;
    requestId: string;
    kind: 'probe' | 'authenticate';
    configId: AgentConfigId;
    force?: boolean;
    methodId?: string;
    signal?: AbortSignal;
    onProgress: (progress: unknown) => void;
  }) => {
    await waitForContentAdmission(args.signal);
    const capabilities = await getMachineProtocolCapabilities(args.machineId);
    if (
      ((capabilities as Record<string, unknown> | undefined)?.e2eeAcpInteraction ?? 0) !==
      E2EE_ACP_INTERACTION_PROTOCOL_VERSION
    )
      throw new Error('Encrypted ACP interaction is not supported by this machine');
    if (!protectedRpcAvailable || disposePromise || args.signal?.aborted)
      throw new Error('e2ee_rpc_unavailable');
    const crypto = await createAcpInteractionCrypto();
    if (disposePromise || args.signal?.aborted) {
      crypto.dispose();
      throw new Error('e2ee_rpc_unavailable');
    }
    let first = true;
    const operation = createAcpInteraction(
      {
        ...crypto,
        newRequestId: () => {
          if (first) {
            first = false;
            return args.requestId.replaceAll('-', '');
          }
          return globalThis.crypto.randomUUID().replaceAll('-', '');
        },
        transport: async ({ requestId, expectedDevice, params, signal, onPrepared }) => {
          // Retirement fences ordinary work immediately. Existing interactions alone
          // may use their already-open channel to send the final best-effort cancel.
          const closingCancel = params.action === 'cancel' && encryptedAcpCloseCancellation;
          if (!closingCancel) await waitForContentAdmission(signal);
          const dispatch = closingCancel ? encryptedDispatch : await ensureEncryptedRpc();
          if (!dispatch) throw new Error('e2ee_rpc_unavailable');
          let signer = '';
          const response = await dispatch.requestFeature(
            {
              workspaceId,
              machineId: args.machineId,
              method: 'machine/acp-interaction',
              params: E2eeAcpInteractionParamsSchema.parse(params),
              timeoutMs: 10000,
            },
            {
              requestId,
              expectedDevice,
              signal,
              onPrepared: (device) => {
                signer = device;
                onPrepared?.(device);
              },
            }
          );
          if (!response.ok) throw new Error('Encrypted ACP interaction failed');
          return { requesterDevice: signer, response: response.result };
        },
        parseProgress: (value) =>
          args.kind === 'probe'
            ? MachineAcpBinaryProgressMessageSchema.parse(value)
            : MachineAcpAuthenticationProgressMessageSchema.parse(value),
        parseResult: (kind, value) =>
          kind === 'probe'
            ? MachineAcpCapabilitiesRefreshResponseSchema.parse(value)
            : MachineAcpAuthenticateResponseSchema.parse(value),
      },
      {
        workspaceId,
        machineId: args.machineId,
        kind: args.kind,
        configId: args.configId,
        force: args.force,
        methodId: args.methodId,
        timeoutMs: args.kind === 'probe' ? ACP_CAPABILITIES_REFRESH_CLIENT_BACKSTOP_MS : 300000,
        requestTimeoutMs: 10000,
        pollIntervalMs: 500,
        maxPolls: 2000,
        signal: args.signal,
        onProgress: args.onProgress,
      }
    );
    encryptedAcpActive.add(operation);
    const settle = () => {
      encryptedAcpActive.delete(operation);
      crypto.dispose();
    };
    void operation.result.then(settle, settle);
    return operation;
  };

  const performMachineAcpCapabilitiesRefreshViaRpc = async (
    message: Extract<ClientToServer, { type: 'machine/acp-capabilities-refresh' }>,
    options: {
      signal?: AbortSignal;
      onProgress?: (progress: MachineAcpBinaryProgressMessage) => void;
    } = {}
  ): Promise<MachineAcpCapabilitiesRefreshResponse> => {
    try {
      const client = await getMachineRpcClient(message.machineId);
      const response = await client.requestMachineAcpCapabilitiesRefresh({
        configId: message.configId,
        force: message.force,
        ...(message.readModelOptions ? { readModelOptions: true as const } : {}),
        onProgress: (progress) => {
          if (!options.signal?.aborted) {
            handleMachineAcpBinaryProgress({ ...progress, machineId: message.machineId });
            options.onProgress?.({ ...progress, machineId: message.machineId });
          }
        },
        signal: options.signal,
        // Backstop only: the machine owns this deadline and reports its own
        // reason, so this must stay above the machine's worst case rather than
        // expiring a refresh the machine is still working on.
        timeoutMs: ACP_CAPABILITIES_REFRESH_CLIENT_BACKSTOP_MS,
      });
      return (
        response ?? {
          type: 'machine/acp-capabilities-refresh_response',
          machineId: message.machineId,
          configId: message.configId,
          cliType: 'builtin',
          agentType: 'unknown',
          success: false,
          error: 'timeout: ACP capability refresh timed out',
        }
      );
    } catch (error) {
      return {
        type: 'machine/acp-capabilities-refresh_response',
        machineId: message.machineId,
        configId: message.configId,
        cliType: 'builtin',
        agentType: 'unknown',
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  };

  type AcpCapabilitiesRefreshInFlightEntry = {
    readonly controller: AbortController;
    readonly promise: Promise<MachineAcpCapabilitiesRefreshResponse | null>;
    readonly consumers: Set<{
      readonly onProgress?: (progress: MachineAcpBinaryProgressMessage) => void;
    }>;
    readonly clearActiveConfigProgress: () => void;
  };
  const inFlightAcpCapabilitiesRefreshes = new Map<string, AcpCapabilitiesRefreshInFlightEntry>();

  const executeMachineAcpCapabilitiesRefresh = async (
    message: Extract<ClientToServer, { type: 'machine/acp-capabilities-refresh' }>,
    options: {
      signal: AbortSignal;
      onProgress: (progress: MachineAcpBinaryProgressMessage) => void;
    }
  ): Promise<MachineAcpCapabilitiesRefreshResponse | null> => {
    const { signal, onProgress } = options;
    if (signal.aborted) return null;
    const routeReady = waitForMachineRouteIfNeeded(message.machineId);
    await waitForPromiseOrAbort(routeReady, signal);
    if (signal.aborted) return null;

    // Both planes parse this request strictly on the machine, so `force` is
    // negotiated once here rather than per transport. A daemon that did not
    // advertise the capability has no cache to opt out of, so dropping the field
    // still gives every forced caller the probe it asked for.
    const {
      force: requestedForce,
      readModelOptions: requestedModelOptions,
      ...baseMessage
    } = message;
    const protocolCapabilities = await getMachineProtocolCapabilities(message.machineId);
    if (signal.aborted) return null;
    const negotiatedMessage = {
      ...baseMessage,
      ...negotiatedAcpCapabilitiesRefreshForce({ protocolCapabilities }, requestedForce),
      ...negotiatedAcpModelOptionsRead({ protocolCapabilities }, requestedModelOptions),
    };

    if (targetRouter.getPlaneForMachine(message.machineId) === 'local') {
      if (!canUseLocalSessionControl(message)) {
        return {
          type: 'machine/acp-capabilities-refresh_response',
          machineId: message.machineId,
          configId: message.configId,
          cliType: 'builtin',
          agentType: 'unknown',
          success: false,
          error: `Local session control cannot route ${message.type} to machine ${message.machineId}`,
        };
      }
      const localRequest = requestLocalSessionControl(negotiatedMessage, {
        onProgress: (progress) => {
          if (!signal.aborted) onProgress(progress);
        },
      });
      const localResult = await waitForPromiseOrAbort(localRequest, signal);
      if (!localResult || signal.aborted) return null;
      if (!localResult.ok) {
        return {
          type: 'machine/acp-capabilities-refresh_response',
          machineId: message.machineId,
          configId: message.configId,
          cliType: 'builtin',
          agentType: 'unknown',
          success: false,
          error: localResult.error,
        };
      }
      for (const response of localResult.responses) {
        if (response.type === 'machine/acp-binary-progress') {
          handleMachineAcpBinaryProgress(response);
          onProgress(response);
        }
      }
      return (
        localResult.responses.find(
          (response): response is MachineAcpCapabilitiesRefreshResponse =>
            response.type === 'machine/acp-capabilities-refresh_response' &&
            response.machineId === message.machineId &&
            response.configId === message.configId
        ) ?? {
          type: 'machine/acp-capabilities-refresh_response',
          machineId: message.machineId,
          configId: message.configId,
          cliType: 'builtin',
          agentType: 'unknown',
          success: false,
          error: 'Local session control did not return an ACP capability refresh response',
        }
      );
    }

    if (!cloudPlaneEnabled) {
      return {
        type: 'machine/acp-capabilities-refresh_response',
        machineId: message.machineId,
        configId: message.configId,
        cliType: 'builtin',
        agentType: 'unknown',
        success: false,
        error: 'Cloud Machine RPC is disabled in local-only sync mode',
      };
    }
    if (protectedContent) {
      try {
        const operation = await startEncryptedAcp({
          machineId: message.machineId,
          requestId: globalThis.crypto.randomUUID(),
          kind: 'probe',
          configId: message.configId,
          force: negotiatedMessage.force,
          signal,
          onProgress: (value) => {
            const progress = MachineAcpBinaryProgressMessageSchema.parse(value);
            if (progress.machineId !== message.machineId)
              throw new Error('ACP progress machine mismatch');
            handleMachineAcpBinaryProgress({ ...progress, machineId: message.machineId });
            onProgress({ ...progress, machineId: message.machineId });
          },
        });
        const response = MachineAcpCapabilitiesRefreshResponseSchema.parse(await operation.result);
        if (response.machineId !== message.machineId || response.configId !== message.configId)
          throw new Error('ACP probe target mismatch');
        if (response.capability?.models.some((model) => typeof model.name !== 'string'))
          throw new Error('Invalid ACP capability models');
        return {
          ...response,
          machineId: message.machineId,
          configId: message.configId,
        } as MachineAcpCapabilitiesRefreshResponse;
      } catch (error) {
        if (signal.aborted) return null;
        return {
          type: 'machine/acp-capabilities-refresh_response',
          machineId: message.machineId,
          configId: message.configId,
          cliType: 'builtin',
          agentType: 'unknown',
          success: false,
          error: error instanceof Error ? error.message : 'Encrypted ACP probe failed',
        };
      }
    }
    const request = performMachineAcpCapabilitiesRefreshViaRpc(negotiatedMessage, {
      signal,
      onProgress,
    });
    return waitForPromiseOrAbort(request, signal);
  };

  const requestMachineAcpCapabilitiesRefresh = async (
    message: Extract<ClientToServer, { type: 'machine/acp-capabilities-refresh' }>,
    options: {
      signal?: AbortSignal;
      onProgress?: (progress: MachineAcpBinaryProgressMessage) => void;
    } = {}
  ): Promise<MachineAcpCapabilitiesRefreshResponse | null> => {
    const { signal, onProgress } = options;
    if (signal?.aborted || disposePromise) return null;
    const dedupeKey = JSON.stringify([
      message.machineId,
      message.configId,
      Boolean(message.force),
      Boolean(message.readModelOptions),
    ]);
    let entry = inFlightAcpCapabilitiesRefreshes.get(dedupeKey);
    if (entry?.controller.signal.aborted) {
      inFlightAcpCapabilitiesRefreshes.delete(dedupeKey);
      entry = undefined;
    }
    if (!entry) {
      const controller = new AbortController();
      const consumers = new Set<{
        readonly onProgress?: (progress: MachineAcpBinaryProgressMessage) => void;
      }>();
      let activeConfigProgressAgentType: string | undefined;
      const clearActiveConfigProgress = () => {
        if (activeConfigProgressAgentType !== undefined) {
          const agentType = activeConfigProgressAgentType;
          activeConfigProgressAgentType = undefined;
          clearStaleConfigRuntimeProgress(message.machineId, agentType, message.configId);
        }
      };
      const createdEntry: AcpCapabilitiesRefreshInFlightEntry = {
        controller,
        consumers,
        clearActiveConfigProgress,
        promise: executeMachineAcpCapabilitiesRefresh(message, {
          signal: controller.signal,
          onProgress: (progress) => {
            if (progress.configId === message.configId) {
              if (
                progress.status === 'downloading' ||
                progress.status === 'verifying' ||
                progress.status === 'extracting' ||
                progress.status === 'publishing'
              ) {
                activeConfigProgressAgentType = progress.agentType;
              } else if (progress.status !== 'reading-model-options') {
                activeConfigProgressAgentType = undefined;
              }
            }
            for (const consumer of consumers) {
              consumer.onProgress?.(progress);
            }
          },
        }).finally(() => {
          clearActiveConfigProgress();
          if (inFlightAcpCapabilitiesRefreshes.get(dedupeKey) === createdEntry) {
            inFlightAcpCapabilitiesRefreshes.delete(dedupeKey);
          }
        }),
      };
      inFlightAcpCapabilitiesRefreshes.set(dedupeKey, createdEntry);
      entry = createdEntry;
    }

    const activeEntry = entry;
    const consumer = { onProgress };
    activeEntry.consumers.add(consumer);
    const detach = () => {
      activeEntry.consumers.delete(consumer);
      if (activeEntry.consumers.size === 0 && !activeEntry.controller.signal.aborted) {
        if (inFlightAcpCapabilitiesRefreshes.get(dedupeKey) === activeEntry) {
          inFlightAcpCapabilitiesRefreshes.delete(dedupeKey);
        }
        activeEntry.clearActiveConfigProgress();
        activeEntry.controller.abort();
      }
    };

    if (!signal) {
      try {
        return await activeEntry.promise;
      } finally {
        activeEntry.consumers.delete(consumer);
      }
    }
    if (signal.aborted) {
      detach();
      return null;
    }
    return await new Promise<MachineAcpCapabilitiesRefreshResponse | null>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        detach();
        resolve(null);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      void activeEntry.promise.then(
        (result) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          activeEntry.consumers.delete(consumer);
          resolve(result);
        },
        (error) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          activeEntry.consumers.delete(consumer);
          reject(error);
        }
      );
    });
  };

  const dispatchEncryptedAcpAuthentication = async (
    message: Extract<ClientToServer, { type: 'machine/acp-authenticate' }>,
    routeSignal?: AbortSignal
  ) => {
    const key = encryptedAcpKey(
      message.machineId,
      message.action === 'start' ? message.requestId : message.authenticationRequestId
    );
    try {
      if (message.action === 'start') {
        const startController = new AbortController();
        if (routeSignal?.aborted) throw new Error('ACP authentication cancelled');
        routeSignal?.addEventListener('abort', () => startController.abort(), { once: true });
        let pendingOperation: ReturnType<typeof startEncryptedAcp>;
        const pending = {
          cancel: async () => {
            startController.abort();
            const operation = await pendingOperation.catch(() => null);
            if (operation) await operation.cancel();
          },
          submit: async (id: string, input: unknown) => {
            const operation = await pendingOperation;
            await operation.submit(id, input);
          },
        };
        encryptedAcpOperations.set(key, pending);
        pendingOperation = startEncryptedAcp({
          machineId: message.machineId,
          requestId: message.requestId,
          kind: 'authenticate',
          configId: message.configId,
          methodId: message.methodId,
          signal: startController.signal,
          onProgress: (value) => {
            const progress = MachineAcpAuthenticationProgressMessageSchema.parse(value);
            if (
              progress.machineId !== message.machineId ||
              progress.requestId !== message.requestId.replaceAll('-', '')
            )
              throw new Error('ACP authentication progress target mismatch');
            handleMachineAcpAuthenticationProgress({
              ...progress,
              machineId: message.machineId,
              requestId: message.requestId,
            });
          },
        });
        try {
          const operation = await pendingOperation;
          const response = MachineAcpAuthenticateResponseSchema.parse(await operation.result);
          if (
            response.machineId !== message.machineId ||
            response.requestId !== message.requestId.replaceAll('-', '')
          )
            throw new Error('ACP authentication target mismatch');
          handleMachineAcpAuthenticateResponse({
            ...response,
            machineId: message.machineId,
            requestId: message.requestId,
          });
        } finally {
          if (encryptedAcpOperations.get(key) === pending) encryptedAcpOperations.delete(key);
        }
        return;
      }
      const operation = encryptedAcpOperations.get(key);
      if (!operation) throw new Error('ACP authentication is not running');
      if (message.action === 'cancel') await operation.cancel();
      else if (message.action === 'submit-code')
        await operation.submit('authorization-code', {
          action: 'submit-code',
          authorizationCode: message.authorizationCode,
        });
      else
        await operation.submit(message.interactionId, {
          action: 'submit-input',
          authenticationInput: message.authenticationInput,
        });
      handleMachineAcpAuthenticateResponse({
        type: 'machine/acp-authenticate_response',
        machineId: message.machineId,
        requestId: message.requestId,
        agentType: 'unknown',
        success: true,
        disposition: message.action === 'cancel' ? 'cancelled' : 'input-accepted',
      });
    } catch (error) {
      handleMachineAcpAuthenticateResponse({
        type: 'machine/acp-authenticate_response',
        machineId: message.machineId,
        requestId: message.requestId,
        agentType: 'unknown',
        success: false,
        disposition: 'error',
        error: error instanceof Error ? error.message : 'Encrypted ACP authentication failed',
      });
    }
  };

  const dispatchMachineAcpAuthenticateViaRpc = async (
    message: Extract<ClientToServer, { type: 'machine/acp-authenticate' }>
  ): Promise<void> => {
    try {
      const client = await getMachineRpcClient(message.machineId);
      const common = {
        requestId: message.requestId,
        onProgress: handleMachineAcpAuthenticationProgress,
        timeoutMs: 300000,
      };
      const response = await (async () => {
        switch (message.action) {
          case 'start':
            await requireRpcSecretPeer(await getMachineProtocolCapabilities(message.machineId));
            return client.requestMachineAcpAuthenticate({
              ...common,
              action: message.action,
              configId: message.configId,
              ...(message.methodId ? { methodId: message.methodId } : {}),
            });
          case 'cancel':
            return client.requestMachineAcpAuthenticate({
              ...common,
              action: message.action,
              authenticationRequestId: message.authenticationRequestId,
            });
          case 'submit-code':
            return client.requestMachineAcpAuthenticate({
              ...common,
              action: message.action,
              authenticationRequestId: message.authenticationRequestId,
              authorizationCode: message.authorizationCode,
            });
          case 'submit-input':
            return client.requestMachineAcpAuthenticate({
              ...common,
              action: message.action,
              authenticationRequestId: message.authenticationRequestId,
              interactionId: message.interactionId,
              authenticationInput: message.authenticationInput,
            });
          default:
            throw new Error('Unsupported ACP authentication action');
        }
      })();
      handleMachineAcpAuthenticateResponse(
        response ?? {
          type: 'machine/acp-authenticate_response',
          machineId: message.machineId,
          requestId: message.requestId,
          agentType: 'unknown',
          success: false,
          disposition: 'error',
          error: 'timeout: ACP authentication timed out',
        }
      );
    } catch (error) {
      handleMachineAcpAuthenticateResponse({
        type: 'machine/acp-authenticate_response',
        machineId: message.machineId,
        requestId: message.requestId,
        agentType: 'unknown',
        success: false,
        disposition: 'error',
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const dispatchMachineAcpBinaryStatusViaRpc = async (
    message: Extract<ClientToServer, { type: 'machine/acp-binary-status' }>
  ): Promise<void> => {
    try {
      const client = await getMachineRpcClient(message.machineId);
      const response = await client.requestMachineAcpBinaryStatus({
        agentType: message.agentType,
        includeRuntimeUpdate: message.includeRuntimeUpdate,
        timeoutMs: 30000,
      });
      handleMachineAcpBinaryStatusResponse(
        response ?? {
          type: 'machine/acp-binary-status_response',
          machineId: message.machineId,
          agentType: message.agentType,
          success: false,
          status: 'not-installed',
          error: 'timeout: ACP binary status request timed out',
        }
      );
    } catch (error) {
      handleMachineAcpBinaryStatusResponse({
        type: 'machine/acp-binary-status_response',
        machineId: message.machineId,
        agentType: message.agentType,
        success: false,
        status: 'not-installed',
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const dispatchMachineAcpBinaryInstallViaRpc = async (
    message: Extract<ClientToServer, { type: 'machine/acp-binary-install' }>
  ): Promise<void> => {
    try {
      const client = await getMachineRpcClient(message.machineId);
      const response = await client.requestMachineAcpBinaryInstall({
        agentType: message.agentType,
        onProgress: handleMachineAcpBinaryProgress,
        timeoutMs: 300000,
      });
      handleMachineAcpBinaryInstallResponse(
        response ?? {
          type: 'machine/acp-binary-install_response',
          machineId: message.machineId,
          agentType: message.agentType,
          success: false,
          error: 'timeout: ACP binary install timed out',
        }
      );
    } catch (error) {
      handleMachineAcpBinaryInstallResponse({
        type: 'machine/acp-binary-install_response',
        machineId: message.machineId,
        agentType: message.agentType,
        success: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const canUseLocalSessionControl = (message: ClientToServer): boolean => {
    if (typeof window === 'undefined') {
      return false;
    }
    if (!window.__LODY_ELECTRON__) {
      return false;
    }
    if (!getIpcServices()) {
      return false;
    }
    if (!isLocalSessionControlRequest(message)) {
      return false;
    }
    if (targetRouter.getPlaneForMachine(message.machineId) !== 'local') {
      return false;
    }
    if (
      (message.type === 'session/create' || message.type === 'session/chat') &&
      message.project?.kind !== 'local'
    ) {
      return false;
    }
    return true;
  };

  const requestLocalSessionControl = async (
    message: ClientLocalSessionControlRequest,
    options: { onProgress?: (progress: MachineAcpBinaryProgressMessage) => void } = {}
  ): Promise<LocalSessionControlRequestResult> => {
    if (typeof window === 'undefined') {
      return { ok: false, error: 'Local session control requires the Electron renderer' };
    }
    if (!getIpcServices()) {
      return { ok: false, error: 'Local session control bridge is not available' };
    }

    try {
      await waitForContentAdmission();
      const streamedProgressCounts = new Map<string, number>();
      const result = await sendLocalSessionControl(message, (payload) => {
        const validated = ServerToClientSchema.safeParse(payload);
        if (!validated.success) {
          console.warn('createWorkspaceRuntime: invalid streamed local control response', {
            message: payload,
            error: validated.error,
          });
          return;
        }
        const controlMessage = validated.data;
        if (
          controlMessage.type !== 'machine/acp-binary-progress' &&
          controlMessage.type !== 'machine/acp-authentication-progress'
        ) {
          return;
        }
        const key = JSON.stringify(controlMessage);
        streamedProgressCounts.set(key, (streamedProgressCounts.get(key) ?? 0) + 1);
        handleControlMessage(controlMessage as ControlResponseMessage);
        if (controlMessage.type === 'machine/acp-binary-progress') {
          options.onProgress?.(controlMessage as MachineAcpBinaryProgressMessage);
        }
      });
      if (!result.ok) {
        console.warn('createWorkspaceRuntime: local session control rejected message', {
          type: message.type,
          error: result.error,
        });
        return {
          ok: false,
          error: `Local session control rejected ${message.type}: ${result.error}`,
        };
      }

      const responses: ControlResponseMessage[] = [];
      for (const payload of result.responses) {
        const validated = ServerToClientSchema.safeParse(payload);
        if (!validated.success) {
          console.warn('createWorkspaceRuntime: invalid local session control response', {
            message: payload,
            error: validated.error,
          });
          return {
            ok: false,
            error: `Local session control returned an invalid response for ${message.type}`,
          };
        }
        const controlMessage = validated.data;
        const streamedKey = JSON.stringify(controlMessage);
        const streamedCount = streamedProgressCounts.get(streamedKey) ?? 0;
        if (streamedCount > 0) {
          if (streamedCount === 1) {
            streamedProgressCounts.delete(streamedKey);
          } else {
            streamedProgressCounts.set(streamedKey, streamedCount - 1);
          }
          continue;
        }
        if (
          controlMessage.type === 'session/create_response' ||
          controlMessage.type === 'session/cancel_response' ||
          controlMessage.type === 'session/chat_response' ||
          controlMessage.type === 'machine/status_response' ||
          controlMessage.type === 'machine/ping_response' ||
          controlMessage.type === 'machine/restart_response' ||
          controlMessage.type === 'machine/upgrade_response' ||
          controlMessage.type === 'machine/provider-rate-limits-refresh_response' ||
          controlMessage.type === 'machine/acp-capabilities-refresh_response' ||
          controlMessage.type === 'machine/acp-authenticate_response' ||
          controlMessage.type === 'machine/acp-authentication-progress' ||
          controlMessage.type === 'machine/acp-binary-status_response' ||
          controlMessage.type === 'machine/acp-binary-install_response' ||
          controlMessage.type === 'machine/acp-binary-progress'
        ) {
          responses.push(controlMessage as ControlResponseMessage);
        }
      }
      return { ok: true, responses };
    } catch (error) {
      console.warn('createWorkspaceRuntime: local session control request failed', {
        error,
        type: message.type,
      });
      return {
        ok: false,
        error: `Local session control failed for ${message.type}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      };
    }
  };

  const sendControlViaLocalSessionControl = async (
    message: ClientLocalSessionControlRequest
  ): Promise<LocalSessionControlDispatchResult> => {
    const result = await requestLocalSessionControl(message);
    if (!result.ok) {
      return { handled: false, error: result.error };
    }
    for (const response of result.responses) {
      handleControlMessage(response);
    }
    return { handled: true };
  };

  const handleMachineControlTransportFailure = (
    message: MachineControlRequest,
    error: string
  ): void => {
    if (message.type === 'machine/status') {
      handleMachineStatusResponse({
        type: 'machine/status_response',
        machineId: message.machineId,
        success: false,
        error,
      });
      return;
    }
    if (message.type === 'machine/ping') {
      handleMachinePingResponse({
        type: 'machine/ping_response',
        machineId: message.machineId,
        requestId: message.requestId,
        success: false,
        error,
      });
      return;
    }
    if (message.type === 'machine/restart') {
      handleMachineRestartResponse({
        type: 'machine/restart_response',
        machineId: message.machineId,
        requestId: message.requestId,
        success: false,
        accepted: false,
        disposition: 'error',
        error,
      });
      return;
    }
    if (message.type === 'machine/upgrade') {
      handleMachineUpgradeResponse({
        type: 'machine/upgrade_response',
        machineId: message.machineId,
        requestId: message.requestId,
        success: false,
        accepted: false,
        disposition: 'error',
        targetVersion: message.targetVersion,
        error,
      });
      return;
    }
    if (message.type === 'machine/acp-authenticate') {
      handleMachineAcpAuthenticateResponse({
        type: 'machine/acp-authenticate_response',
        machineId: message.machineId,
        requestId: message.requestId,
        agentType: 'unknown',
        success: false,
        disposition: 'error',
        error,
      });
      return;
    }
    if (message.type === 'machine/acp-binary-status') {
      handleMachineAcpBinaryStatusResponse({
        type: 'machine/acp-binary-status_response',
        machineId: message.machineId,
        agentType: message.agentType,
        success: false,
        status: 'error',
        error,
      });
      return;
    }
    handleMachineAcpBinaryInstallResponse({
      type: 'machine/acp-binary-install_response',
      machineId: message.machineId,
      agentType: message.agentType,
      success: false,
      error,
    });
  };

  const rejectLegacyControlMessage = (message: ClientToServer): void => {
    if (message.type === 'session/create') {
      handleSessionCreateResponse({
        type: 'session/create_response',
        sessionId: message.sessionId,
        success: false,
        error: 'legacy_control_removed',
      });
      return;
    }

    if (message.type === 'session/chat') {
      handleSessionChatResponse({
        type: 'session/chat_response',
        sessionId: message.sessionId,
        userTurnId: message.userTurnId,
        success: false,
        error: 'legacy_control_removed',
      });
      return;
    }

    if (message.type === 'session/cancel') {
      handleSessionCancelResponse({
        type: 'session/cancel_response',
        sessionId: message.sessionId,
        success: false,
        error: 'legacy_control_removed',
      });
    }
  };

  const sendControl = (message: ClientToServer) => {
    if (!validateControlMessage(message)) {
      return;
    }

    if (message.type === 'machine/acp-capabilities-refresh') {
      console.warn(
        'createWorkspaceRuntime: sendControl does not support capability refresh; use requestMachineAcpCapabilitiesRefresh so the response and cancellation stay scoped to the caller'
      );
      return;
    }

    if (isMachineControlRequest(message)) {
      let acpStart: AbortController | undefined;
      let acpKey: string | undefined;
      if (protectedContent && message.type === 'machine/acp-authenticate') {
        acpKey = encryptedAcpKey(
          message.machineId,
          message.action === 'start' ? message.requestId : message.authenticationRequestId
        );
        if (message.action === 'start') {
          acpStart = new AbortController();
          encryptedAcpStarts.set(acpKey, acpStart);
          if (encryptedAcpCancelOverflow) acpStart.abort();
          const earlyCancel = encryptedAcpEarlyCancels.get(acpKey);
          if (earlyCancel) {
            clearTimeout(earlyCancel);
            encryptedAcpEarlyCancels.delete(acpKey);
            acpStart.abort();
          }
        } else if (message.action === 'cancel') {
          const active = encryptedAcpStarts.get(acpKey);
          if (active) active.abort();
          else if (!encryptedAcpEarlyCancels.has(acpKey) && encryptedAcpEarlyCancels.size < 1024) {
            const key = acpKey;
            encryptedAcpEarlyCancels.set(
              key,
              setTimeout(() => encryptedAcpEarlyCancels.delete(key), 300000)
            );
          } else if (!encryptedAcpEarlyCancels.has(acpKey)) {
            if (encryptedAcpCancelOverflow) clearTimeout(encryptedAcpCancelOverflow);
            encryptedAcpCancelOverflow = setTimeout(() => {
              encryptedAcpCancelOverflow = undefined;
            }, 300000);
          }
        }
      }
      void (async () => {
        await waitForMachineRouteIfNeeded(message.machineId);
        if (targetRouter.getPlaneForMachine(message.machineId) === 'local') {
          if (!canUseLocalSessionControl(message)) {
            handleMachineControlTransportFailure(
              message,
              `Local session control cannot route ${message.type} to machine ${message.machineId}`
            );
            return;
          }
          const result = await sendControlViaLocalSessionControl(message);
          if (result.handled) {
            return;
          }
          handleMachineControlTransportFailure(message, result.error);
          return;
        }

        if (!cloudPlaneEnabled) {
          handleMachineControlTransportFailure(
            message,
            `Cloud Machine RPC is disabled for ${message.type} in local-only sync mode`
          );
          return;
        }

        if (message.type === 'machine/status') {
          await dispatchMachineStatusViaRpc(message);
          return;
        }
        if (message.type === 'machine/ping') {
          await dispatchMachinePingViaRpc(message);
          return;
        }
        if (message.type === 'machine/restart') {
          await dispatchMachineRestartViaRpc(message);
          return;
        }
        if (message.type === 'machine/upgrade') {
          await dispatchMachineUpgradeViaRpc(message);
          return;
        }
        if (message.type === 'machine/acp-authenticate' && protectedContent) {
          try {
            await dispatchEncryptedAcpAuthentication(message, acpStart?.signal);
          } finally {
            if (acpStart && acpKey && encryptedAcpStarts.get(acpKey) === acpStart)
              encryptedAcpStarts.delete(acpKey);
          }
          return;
        }
        if (message.type === 'machine/acp-authenticate') {
          await dispatchMachineAcpAuthenticateViaRpc(message);
          return;
        }
        if (message.type === 'machine/acp-binary-status') {
          await dispatchMachineAcpBinaryStatusViaRpc(message);
          return;
        }
        if (message.type === 'machine/acp-binary-install') {
          await dispatchMachineAcpBinaryInstallViaRpc(message);
          return;
        }
      })()
        .catch(() => {
          handleMachineControlTransportFailure(message, 'Machine control request failed');
        })
        .finally(() => {
          if (acpStart && acpKey && encryptedAcpStarts.get(acpKey) === acpStart)
            encryptedAcpStarts.delete(acpKey);
        });
      return;
    }

    if (isLocalSessionControlRequest(message)) {
      void (async () => {
        await waitForMachineRouteIfNeeded(message.machineId);
        if (canUseLocalSessionControl(message)) {
          const result = await sendControlViaLocalSessionControl(message);
          if (result.handled) {
            return;
          }
        }
        rejectLegacyControlMessage(message);
      })();
      return;
    }

    rejectLegacyControlMessage(message);
  };

  let workspaceMetaFirstSynced = false;
  let startupAcpCapabilitiesRefreshCompleted = false;
  // Which configs this runtime has already refreshed. The boolean above only
  // latches when a whole pass survives to its end, and presence leaving 'synced'
  // aborts the pass and re-arms it, so without this set every presence reconnect
  // re-probed every agent config — a real ACP process per config, forever.
  const STARTUP_FLOCK_ROOM_SYNC_DEADLINE_MS = 10_000;
  const startupAcpCapabilitiesRefreshedConfigKeys = new Set<string>();
  let startupAcpCapabilitiesRefreshAbortController: AbortController | null = null;
  let cancelDelayedStartupAcpCapabilitiesRefresh: (() => void) | null = null;
  let startupAcpWindowLockPending = false;
  const hasCanonicalLocalWorkspaceTransport = () =>
    (deps.syncMode === 'local' || nativeMeta !== null) &&
    Boolean(getCanonicalWorkspaceTransportProvider()?.createWorkspaceDataTransport?.(workspaceId));
  const executeStartupAcpCapabilitiesPass = async (): Promise<void> => {
    if (
      startupAcpCapabilitiesRefreshCompleted ||
      startupAcpCapabilitiesRefreshAbortController ||
      disposePromise ||
      !workspaceMetaFirstSynced ||
      presenceTransport.getSyncState() !== 'synced'
    ) {
      return;
    }
    const abortController = new AbortController();
    startupAcpCapabilitiesRefreshAbortController = abortController;

    try {
      const result = await runStartupAcpCapabilitiesRefresh(
        {
          listMachineIds: async () => {
            const authorizedMachineIds = deps.getAuthorizedMachineIds?.() ?? null;
            if (!authorizedMachineIds) return [];
            const machines = await repo.listDoc({ prefix: MACHINE_DOC_PREFIX });
            return machines
              .filter((entry) => !isLoroRepoDocDeleted(entry))
              .map(({ docId }) => docId.slice(MACHINE_DOC_PREFIX.length).trim() as MachineId)
              .filter((machineId) => machineId.length > 0 && authorizedMachineIds.has(machineId));
          },
          isMachineOnline: (machineId) =>
            !abortController.signal.aborted &&
            presenceTransport.getSyncState() === 'synced' &&
            collectOnlineMachineIdsFromPresence(latestPresenceStates, getServerNow()).has(
              machineId
            ),
          listAgentConfigs: async (machineId) =>
            listStartupAgentConfigsForRuntime({
              workspaceId,
              machineId,
              signal: abortController.signal,
              fallbackToFlock: async () => {
                const handle = await repo.openFlockDoc(
                  getMachineFlockDocId(workspaceId, machineId)
                );
                const liveSynced = await waitForActiveMachineFlockRoomSync(
                  machineFlockRuntime,
                  machineId,
                  {
                    timeoutMs: STARTUP_FLOCK_ROOM_SYNC_DEADLINE_MS,
                    signal: abortController.signal,
                  }
                );
                if (!liveSynced && !abortController.signal.aborted) {
                  recordStreamsHttpFallback('forced-sync');
                  await handle.syncOnce().catch((error: unknown) => {
                    console.warn(
                      'createWorkspaceRuntime: startup ACP config sync failed; using local rows',
                      {
                        workspaceId,
                        machineId,
                        error,
                      }
                    );
                  });
                }
                return Object.values(
                  getMachineFlockAgentConfigs(
                    readMachineFlockRowsFromFlock(handle.flock, { families: ['agentConfig'] })
                  )
                );
              },
            }),
          refreshAgentConfig: async (machineId, config, signal = abortController.signal) => {
            if (disposePromise || signal.aborted) {
              return;
            }
            const response = await requestMachineAcpCapabilitiesRefresh(
              {
                type: 'machine/acp-capabilities-refresh',
                machineId,
                workspaceId,
                configId: config.id,
              },
              { signal }
            );
            if (signal.aborted) return;
            if (!response?.success) {
              if (response?.authRequired) {
                return;
              }
              throw new Error(
                response?.error ?? 'ACP capability refresh did not return a response'
              );
            }
            if (signal.aborted) return;
            if (
              response.capability &&
              hasActiveJoinedMachineFlockRoom(machineFlockRuntime, machineId)
            ) {
              applyRefreshedCapability(machineFlockRuntime, machineId, {
                configId: response.configId,
                value: response.capability,
                runtimeOverrides: config.runtimeOverrides,
              });
            } else {
              await resyncMachineFlockRows(
                machineFlockRuntime,
                machineId,
                response.capability
                  ? {
                      refreshedCapability: {
                        configId: response.configId,
                        value: response.capability,
                        runtimeOverrides: config.runtimeOverrides,
                      },
                    }
                  : undefined
              );
            }
          },
          onError: (error, context) => {
            console.warn('createWorkspaceRuntime: startup ACP capability refresh failed', {
              workspaceId,
              ...context,
              error,
            });
          },
        },
        {
          refreshedConfigKeys: startupAcpCapabilitiesRefreshedConfigKeys,
          machineConcurrency: ACP_CAPABILITIES_STARTUP_MACHINE_CONCURRENCY,
          signal: abortController.signal,
        }
      );
      if (!abortController.signal.aborted && !result.hasFailures) {
        startupAcpCapabilitiesRefreshCompleted = true;
      }
    } catch (error: unknown) {
      console.warn('createWorkspaceRuntime: startup ACP capability refresh aborted', {
        workspaceId,
        error,
      });
    } finally {
      if (startupAcpCapabilitiesRefreshAbortController === abortController) {
        startupAcpCapabilitiesRefreshAbortController = null;
      }
      if (
        abortController.signal.aborted &&
        !disposePromise &&
        presenceTransport.getSyncState() === 'synced'
      ) {
        scheduleStartupAcpCapabilitiesRefresh();
      }
    }
  };
  const startStartupAcpCapabilitiesRefresh = (): void => {
    if (
      startupAcpCapabilitiesRefreshCompleted ||
      startupAcpCapabilitiesRefreshAbortController ||
      startupAcpWindowLockPending ||
      disposePromise ||
      !workspaceMetaFirstSynced ||
      presenceTransport.getSyncState() !== 'synced'
    ) {
      return;
    }
    if (
      isElectronRenderer() &&
      typeof navigator !== 'undefined' &&
      typeof navigator.locks?.request === 'function'
    ) {
      startupAcpWindowLockPending = true;
      void navigator.locks
        .request(
          `lody:workspace-startup-acp:${workspaceId}`,
          { ifAvailable: true },
          async (lock) => {
            startupAcpWindowLockPending = false;
            if (!lock || disposePromise) return;
            await executeStartupAcpCapabilitiesPass();
          }
        )
        .catch(() => {
          startupAcpWindowLockPending = false;
        });
      return;
    }
    void executeStartupAcpCapabilitiesPass();
  };
  const scheduleStartupAcpCapabilitiesRefresh = (): void => {
    if (
      deps.backgroundWork === false ||
      startupAcpCapabilitiesRefreshCompleted ||
      startupAcpCapabilitiesRefreshAbortController ||
      cancelDelayedStartupAcpCapabilitiesRefresh ||
      disposePromise ||
      !workspaceMetaFirstSynced ||
      presenceTransport.getSyncState() !== 'synced'
    ) {
      return;
    }

    cancelDelayedStartupAcpCapabilitiesRefresh = scheduleAfterStartupNavigationCooldown(
      () => {
        cancelDelayedStartupAcpCapabilitiesRefresh = null;
        startStartupAcpCapabilitiesRefresh();
      },
      { cooldownMs: ACP_CAPABILITIES_STARTUP_NAVIGATION_COOLDOWN_MS }
    );
  };
  const unsubscribeStartupAcpCapabilitiesPresence = presenceTransport.subscribeSyncState(
    (state) => {
      if (state === 'synced') {
        scheduleStartupAcpCapabilitiesRefresh();
      } else {
        startupAcpCapabilitiesRefreshAbortController?.abort(RUNTIME_ABORT_REASON);
        cancelDelayedStartupAcpCapabilitiesRefresh?.();
        cancelDelayedStartupAcpCapabilitiesRefresh = null;
      }
    }
  );

  type TeardownTransportOptions = {
    stopPresence?: boolean;
    stopRpcClients?: boolean;
    resetStreamsClient?: boolean;
    invalidateTokenProvider?: boolean;
  };

  const teardownTransportSteps = async (
    options: TeardownTransportOptions,
    cloudAddWasInFlight: boolean
  ) => {
    const stopPresence = options.stopPresence ?? true;
    const stopRpcClients = options.stopRpcClients ?? true;
    const resetStreamsClient = options.resetStreamsClient ?? true;
    const invalidateTokenProvider = options.invalidateTokenProvider ?? true;
    // Claim ownership of this generation's token provider up front and close it
    // after room leases are released so overlapping sign-in attaches neither
    // double-close the old provider nor lose their new provider to a late teardown.
    const providerToClose = invalidateTokenProvider ? streamsTokenProvider : null;
    const providerAbortToClose = invalidateTokenProvider ? streamsTokenAbort : null;
    const closeEncryptedRpc = stopRpcClients || invalidateTokenProvider;
    const encryptedDispatchToClose = closeEncryptedRpc ? encryptedDispatch : undefined;
    if (invalidateTokenProvider) {
      streamsTokenProvider = null;
      streamsTokenAbort = null;
      streamsTokenAuthCallback = null;
      streamsWebSocketAuth = null;
      lastStreamsToken = undefined;
    }
    if (closeEncryptedRpc) {
      encryptedDispatch = undefined;
    }

    try {
      // A runtime-wide teardown owns the mux lifecycle. Let an in-flight cloud
      // member attachment observe dispose/auth state and roll itself back before
      // clearing the repo adapter; otherwise addMember() and mux.close() can race.
      const pendingCloudAttach = cloudTransportAttachPromise;
      if (pendingCloudAttach) {
        await pendingCloudAttach.catch(() => undefined);
      }
      while (cloudTransportDetachPromise) {
        await cloudTransportDetachPromise.catch(() => undefined);
      }

      if (!authToken || disposePromise !== null) {
        await Promise.allSettled([...activeRoostReplicas].map((replica) => replica.suspendSync()));
      }
      if (stopPresence) {
        await presenceTransport.stop();
        await Promise.all([machineMonitorTransport.stop(), promptSuggestions.stop()]);
      }
      if (stopRpcClients) {
        for (const client of machineRpcClients.values()) {
          client.stop();
        }
        machineRpcClients.clear();
        machineRpcResponseDispatcher?.stop();
        machineRpcResponseDispatcher = null;
      }
      if (resetStreamsClient) {
        jsonStreamClient = null;
        machineRpcStreamsClientReady = null;
        transportStreamsBaseUrl = null;
        durableStreamsBaseUrl = null;
      }
      detachMetaRoomStatusListener?.();
      detachMetaRoomStatusListener = null;
      metaTracker?.dispose();
      metaTracker = null;
      cloudMetaTracker?.dispose();
      cloudMetaTracker = null;
      initialMetaSyncCompleted = false;
      initialMetaSyncFailed = false;
      metaFirstSyncRecovery = null;
      metaRemoteCursorInvalidated = false;
      clearReconnectingStatusTimer();
      reconnectingStatusVisible = false;
      localReconnectLoop?.stop();
      cloudReconnectLoop?.stop();

      // Unsubscribe from meta room
      if (metaSub) {
        try {
          metaSub.unsubscribe();
        } catch {
          // ignore
        }
        metaSub = null;
      }

      eagerSyncWorkerClient?.cancelAll();
      // Remove both planes' transports (loro-repo keeps room leases; their
      // bindings report 'detached' until a later attach).
      if (transportAttached || localLoroTransport || cloudAddWasInFlight) {
        // An add still routing rooms is removed now, not when it resolves, so a
        // sign-out never returns with the old credentials' transport registered.
        if (transportAttached || localLoroTransport) {
          await repo.removeTransport('local', { close: true }).catch(() => undefined);
        }
        await removeCloudTransport();
        transportAttached = false;
      }
      localLoroTransport = null;
      promptSuggestions.detachLocal();
      localMachineMonitorTransport?.stop();
      localMachineMonitorTransport = null;
      cloudTransportAttached = false;
      if (localDataPlaneConnectionDispose) {
        localDataPlaneConnectionDispose();
        localDataPlaneConnectionDispose = null;
      }
      if (localPresenceUnsubscribe) {
        localPresenceUnsubscribe();
        localPresenceUnsubscribe = null;
      }

      emitControlConnectionState();
    } finally {
      try {
        if (encryptedDispatchToClose) {
          await encryptedDispatchToClose.close();
        }
      } finally {
        if (providerToClose) {
          providerAbortToClose?.abort();
          providerToClose.invalidate();
          await providerToClose.close();
        } else if (providerAbortToClose) {
          providerAbortToClose.abort();
        }
      }
    }
  };

  const teardownTransport = async (options: TeardownTransportOptions = {}) => {
    // Everything that could start or resume a web attach is fenced before the
    // first await: supersede in-flight attaches, then stop the retry loop and
    // drop its pending attempt. Every retry path (loop, wake edge, same-token
    // replay) requires a pending attempt, so none can start an attach on the
    // provider this teardown is about to invalidate. An in-flight attach may be
    // blocked (e.g. on the suspect Meta checkpoint delete), so it is not
    // awaited; it checks the generation after every await and publishes nothing.
    webAttachGeneration += 1;
    // Captured with the generation bump: the attach runs synchronously from its
    // last generation check into addTransport, so no add can start unseen.
    const cloudAddWasInFlight = webCloudAddsInFlight.size > 0;
    webAttachReconnectLoop?.stop();
    webTransportAttachPending = null;
    await teardownTransportSteps(options, cloudAddWasInFlight);
  };

  const startPresenceTransport = () => {
    switch (streamsPlane.kind) {
      case 'local-only':
        return;
      case 'app-server': {
        presenceTransport.start({ mode: 'app-server' });
        if (protectedContent) return;
        promptSuggestions.start({ mode: 'app-server' });
        machineMonitorTransport.start({ mode: 'app-server' });
        return;
      }
      case 'renderer-streams': {
        if (!streamsTokenProvider) {
          console.warn(
            'createWorkspaceRuntime: cannot start presence transport without token provider',
            {
              workspaceId,
            }
          );
          return;
        }
        const durableBaseUrl = getStreamsBaseUrlForProvider(streamsTokenProvider);
        const shardHostSuffix = getStreamsShardHostSuffixForProvider(streamsTokenProvider);
        const presenceBaseUrl = getLoroStreamsPresenceBaseUrl(
          durableBaseUrl,
          undefined,
          shardHostSuffix
        );
        console.info('createWorkspaceRuntime: starting workspace presence transport', {
          workspaceId,
          baseUrl: presenceBaseUrl,
          durableBaseUrl,
          shardHostSuffix,
        });
        const bucketId = protectedContent ? deps.e2ee?.bucketId() : undefined;
        if (protectedContent && !bucketId) throw new Error('e2ee_content_configuration');
        const sharedAuth = streamsTokenAuthCallback ?? streamsTokenProvider.createAuthCallback();
        const sharedWsAuth = streamsWebSocketEnabled ? workspaceStreamsWebSocketAuth : undefined;
        presenceTransport.start({
          ...(bucketId ? { bucketId } : {}),
          webSocketEnabled: streamsWebSocketEnabled,
          webSocketAuth: sharedWsAuth,
          baseUrl: durableBaseUrl,
          auth: sharedAuth,
          shardHostSuffix,
        });
        if (protectedContent) return;
        promptSuggestions.start({
          webSocketEnabled: streamsWebSocketEnabled,
          webSocketAuth: sharedWsAuth,
          baseUrl: durableBaseUrl,
          auth: sharedAuth,
          shardHostSuffix,
        });
        machineMonitorTransport.start({
          webSocketEnabled: streamsWebSocketEnabled,
          webSocketAuth: sharedWsAuth,
          baseUrl: durableBaseUrl,
          auth: sharedAuth,
          shardHostSuffix,
        });
      }
    }
  };

  const attachLocalLoroDataPlaneTransport = async () => {
    await waitForContentAdmission();
    if (transportAttached) {
      return;
    }

    const rawPeerId =
      globalThis.crypto?.randomUUID?.() ?? `renderer:${Date.now()}:${Math.random().toString(36)}`;
    const peerId = `renderer:${rawPeerId}`;

    const localConnection = createLocalLoroDataPlaneConnection();
    if (!localConnection) {
      // Fail fast: local-first mode without the data-plane bridge would be a
      // runtime with NO transport at all (the Streams path is not a fallback
      // here) and a direct-mode writer authoring into an unsyncable mirror — a
      // silent data black hole. Surface it as a runtime initialization error
      // instead (RuntimeProvider maps this to the error connection state).
      throw new Error(
        `local_loro_data_plane_bridge_unavailable: workspace ${workspaceId} is in ` +
          'Electron local-first mode but the preload loroDataPlane API is missing'
      );
    }
    localDataPlaneConnectionDispose = localConnection.dispose;

    // Subscribe before adding the local transport: connect() immediately sends
    // `subscribe`, and the daemon's initial presence snapshot can arrive before
    // `addTransport` resolves.
    if (getIpcServices() && deps.onPresenceSnapshot) {
      const presenceStore = new EphemeralStore(LODY_PRESENCE_TTL_MS);
      localPresenceUnsubscribe = onIpcEvent('loro.event', (message) => {
        if (message.type !== 'presence') return;
        if (message.workspaceId !== workspaceId) return;
        presenceStore.apply(base64ToBytes(message.dataBase64));
        latestLocalOriginPresenceStates = parseLodyPresenceStates(
          presenceStore.getAllStates() as Record<string, unknown>,
          { minimal: protectedContent }
        );
        publishMergedPresence();
      });
    }

    localLoroTransport = new LocalLoroTransportAdapter({
      workspaceId,
      peerId,
      connection: localConnection.connection,
    });
    localMachineMonitorTransport = new WorkspaceLocalMachineMonitorTransport({
      workspaceId,
      peerId,
      connection: localConnection.connection,
    });
    targetMachineMonitor.setLocalTransport(localMachineMonitorTransport);
    promptSuggestions.attachLocal(localConnection.connection);
    // Routing comes from resolveRoomTransports (wired to the router at repo
    // construction); per-room cloud bindings notify their own subscribers, so
    // the mux-era member-status side channel is gone by design.
    await repo.addTransport('local', localLoroTransport);
    if (disposePromise) throw new Error('Runtime disposed');

    transportAttached = true;
    transportReady.resolve();
    console.info('createWorkspaceRuntime: local Loro data-plane transport attached', {
      workspaceId,
    });
    emitControlConnectionState();
  };

  const ensureLocalTransport = async () => {
    // A failed classification has acquired no local transport. A later valid
    // verdict may start it on this same Repo; actual I/O remains single-flight.
    await waitForContentAdmission();
    localTransportAttachPromise ??= (async () => {
      await attachLocalLoroDataPlaneTransport();
      await ensureMetaRoomSynced();
    })();
    await localTransportAttachPromise;
  };

  const createStreamsDurableTransport = (
    activeStreamsTokenProvider: LoroStreamsTokenProviderLegacy,
    streamsBaseUrl: string
  ): StreamsTransportAdapter => {
    durableStreamsBaseUrl = streamsBaseUrl;
    return createWorkspaceStreamsTransport({
      incompleteRecoveryStore,
      webSocketEnabled: streamsWebSocketEnabled,
      webSocketAuth: streamsWebSocketEnabled ? workspaceStreamsWebSocketAuth : undefined,
      incompleteRecoveryScope,
      recoverFlockCheckpointsOnTimeout: true,
      content: deps.content,
      ...(protectedContent ? { bucketId: deps.e2ee?.bucketId() ?? undefined } : {}),
      repo,
      workspaceId,
      authPoolKey: wsAuthPoolKey,
      documentRemoteCursorStore: remoteCursorStore,
      auth:
        activeStreamsTokenProvider === streamsTokenProvider && streamsTokenAuthCallback
          ? streamsTokenAuthCallback
          : activeStreamsTokenProvider.createAuthCallback(),
      streamsBaseUrl,
      shardHostSuffix: getStreamsShardHostSuffixForProvider(activeStreamsTokenProvider),
    });
  };

  const attachCloudMetaHealthTracker = (): void => {
    // The per-transport binding is stable across cloud detach/attach cycles
    // ('detached' while absent), so this tracker survives token rotations.
    const cloudMetaSub = metaSub?.subscription('cloud');
    if (!cloudMetaSub) {
      return;
    }
    cloudMetaTracker?.dispose();
    const currentCloudMetaTracker = createTrackedRoomSyncTracker(cloudMetaSyncRoomId);
    cloudMetaTracker = currentCloudMetaTracker;
    currentCloudMetaTracker.attach(cloudMetaSub);
    void cloudMetaSub.firstSyncedWithRemote
      .then(() => {
        if (cloudMetaTracker === currentCloudMetaTracker) {
          currentCloudMetaTracker.markFirstSynced();
          // This binding's session started after the suspect checkpoint was
          // deleted, so its first sync ends the recovery episode. A late
          // success from a replaced tracker never reaches here.
          if (cloudAttachDroppedSuspectCheckpoint) {
            clearMetaRemoteCursorBypass();
          }
          sessionStreamGcScheduler?.notifyMetaSynced();
        }
      })
      .catch(() => {
        if (cloudMetaTracker === currentCloudMetaTracker) {
          currentCloudMetaTracker.markFirstSyncFailed();
        }
      });
  };

  const mountAppServerPlane = async (options: {
    startPresence: boolean;
    generation?: number;
    isCurrent: () => boolean;
    onMounted: () => void;
    label: string;
    startedAt: number;
  }): Promise<void> => {
    await waitForContentAdmission();
    if (!options.isCurrent()) {
      return;
    }
    if (options.startPresence) {
      startPresenceTransport();
    }
    if (!protectedContent) {
      void ensureMachineRpcStreamsClient().catch((error) => {
        console.warn('Failed to initialize app-server plaintext RPC client', {
          workspaceId,
          error,
        });
      });
    } else if (encryptedRpcWarmEnabled) {
      warmEncryptedRpc(options.generation);
    }
    options.onMounted();
    console.info(options.label, {
      workspaceId,
      elapsedMs: Date.now() - options.startedAt,
    });
  };

  const attachTransportAdapter = async (options: {
    startPresence: boolean;
    generation: number;
  }) => {
    const shouldStartPresence = options.startPresence;
    const assertCurrentGeneration = () => {
      if (disposePromise || options.generation !== webAttachGeneration) {
        throw new SupersededAttachError();
      }
    };
    const startedAt = Date.now();
    console.info('createWorkspaceRuntime: attaching Loro Streams transport', {
      workspaceId,
      hasAuthToken: !!authToken,
    });
    try {
      if (streamsPlane.kind === 'app-server') {
        await mountAppServerPlane({
          startPresence: shouldStartPresence,
          generation: options.generation,
          isCurrent: () => {
            assertCurrentGeneration();
            return true;
          },
          onMounted: () => {
            transportAttached = true;
            transportReady.resolve();
            emitControlConnectionState();
          },
          label: 'createWorkspaceRuntime: app-server owns workspace streams',
          startedAt,
        });
        return;
      }
      console.debug('createWorkspaceRuntime: prefetching Loro Streams token', { workspaceId });
      const { provider: activeStreamsTokenProvider, streamsBaseUrl } = await prepareStreamsAccess();
      assertCurrentGeneration();
      console.info('createWorkspaceRuntime: Loro Streams token ready', {
        workspaceId,
        streamsBaseUrl,
        elapsedMs: Date.now() - startedAt,
      });
      if (shouldStartPresence) {
        startPresenceTransport();
      }

      if (!protectedContent)
        createMachineRpcJsonStreamClient(activeStreamsTokenProvider, streamsBaseUrl);
      else if (protectedDispatchAvailable && streamsWebSocketEnabled)
        warmEncryptedRpc(options.generation);

      if (isMetaRemoteCursorBypassActive()) {
        await dropSuspectMetaCheckpointBeforeAttach(streamsBaseUrl);
        assertCurrentGeneration();
      }
      const transportAdapter = createStreamsDurableTransport(
        activeStreamsTokenProvider,
        streamsBaseUrl
      );

      // Web routes every room to ['cloud'] (router non-localFirst path), so
      // the single transport must be registered under that id.
      webCloudAddsInFlight.add(options.generation);
      try {
        await repo.addTransport('cloud', transportAdapter, { ephemeral: true });
        countCloudStream();
      } finally {
        webCloudAddsInFlight.delete(options.generation);
      }
      if (disposePromise || options.generation !== webAttachGeneration) {
        // Torn down while addTransport ran: that teardown already removed this
        // transport. Removing 'cloud' again here could hit the next
        // generation's transport of the same id.
        throw new SupersededAttachError();
      }
      cloudStreamsTransport = transportAdapter;
    } catch (error) {
      if (error instanceof SupersededAttachError || options.generation !== webAttachGeneration) {
        // A superseded attach, succeeding or failing, never touches state: its
        // teardown already stopped what it started, and presence, analytics and
        // retry bookkeeping now belong to the next generation.
        throw new SupersededAttachError();
      }
      // runtime_init_failed (spec §5.2, P0): durable transport attach is the
      // gate for all remote sync; surfacing its failure with a reason_code is a
      // churn-attribution signal. Re-thrown so existing error flow is unchanged;
      // dispose-time "Destroyed" teardown is not a product failure.
      if (!isDestroyedError(error)) {
        emitAnalytics('workspace/runtime_init_failed', {
          reason_code: classifyMetaSyncReason(error),
          error_name: error instanceof Error ? error.name : 'unknown',
          transport_attached: transportAttached,
          duration_ms: Date.now() - startedAt,
        });
      }
      if (shouldStartPresence) {
        await presenceTransport.stop();
        await Promise.all([machineMonitorTransport.stop(), promptSuggestions.stop()]);
      }
      throw error;
    }

    transportAttached = true;
    transportReady.resolve();
    console.info('createWorkspaceRuntime: Loro Streams transport attached', {
      workspaceId,
      streamsBaseUrl: transportStreamsBaseUrl,
      elapsedMs: Date.now() - startedAt,
    });
    emitControlConnectionState();
  };

  // Web attaches the durable transport only from setAuthToken and meta-sync
  // recovery. A failure there (for example, the suspect Meta checkpoint cannot
  // be deleted yet) leaves a held token with no transport, and neither the
  // local reconnect loop (requires an attached transport) nor an unchanged
  // token would retry it. Record the failure so webAttachReconnectLoop retries
  // under the shared backoff. Single-flight: concurrent callers share one attach.
  const attachWebDurableTransport = async (options: { startPresence: boolean }): Promise<void> => {
    const generation = webAttachGeneration;
    // Share an attach only within one token generation. An older one is never
    // awaited: it may be stuck (checkpoint delete, room routing), and the
    // teardown that superseded it already fenced its generation and removed
    // its transport, so it can only unwind. The new generation builds its own.
    const inFlight = webTransportAttach;
    if (inFlight?.generation === generation) {
      await inFlight.promise;
      return;
    }
    const pending = (async () => {
      try {
        await attachTransportAdapter({ startPresence: options.startPresence, generation });
        webTransportAttachPending = null;
      } catch (error) {
        if (!(error instanceof SupersededAttachError)) {
          webTransportAttachPending =
            isDestroyedError(error) || disposePromise !== null
              ? null
              : { startPresence: options.startPresence };
        }
        throw error;
      }
    })();
    pendingWebAttaches.add(pending);
    const current = { generation, promise: pending };
    webTransportAttach = current;
    try {
      await pending;
    } finally {
      pendingWebAttaches.delete(pending);
      if (webTransportAttach === current) {
        webTransportAttach = null;
      }
      webAttachReconnectLoop?.update();
    }
  };

  /** False when a later token generation took over; that caller owns the attach. */
  const attachWebDurableTransportUnlessSuperseded = async (options: {
    startPresence: boolean;
  }): Promise<boolean> => {
    try {
      await attachWebDurableTransport(options);
      return true;
    } catch (error) {
      if (error instanceof SupersededAttachError) {
        return false;
      }
      throw error;
    }
  };

  const attachCloudPlaneTransport = async (): Promise<void> => {
    // Single choke point for the local-only zero-cloud-I/O invariant: every
    // caller (token change, reconnect loop, ensureDocStream) funnels here.
    if (!cloudPlaneEnabled) {
      return;
    }
    while (cloudTransportDetachPromise) {
      await cloudTransportDetachPromise.catch(() => undefined);
    }
    if (cloudTransportAttached || !authToken || !isBrowserOnline()) {
      return;
    }
    if (cloudTransportAttachPromise) {
      await cloudTransportAttachPromise;
      return;
    }
    if (!transportAttached) {
      return;
    }
    const pendingAttach = (async () => {
      const startedAt = Date.now();
      if (streamsPlane.kind === 'app-server') {
        await mountAppServerPlane({
          startPresence: true,
          isCurrent: () => !disposePromise && Boolean(authToken) && transportAttached,
          onMounted: () => {
            cloudTransportAttached = true;
            notifyConnectionStateInputsChanged();
          },
          label: 'createWorkspaceRuntime: app-server owns cloud data plane',
          startedAt,
        });
        return;
      }
      const { provider, streamsBaseUrl } = await prepareStreamsAccess();
      if (disposePromise || !authToken) {
        return;
      }
      startPresenceTransport();
      if (!protectedContent) createMachineRpcJsonStreamClient(provider, streamsBaseUrl);
      else if (protectedDispatchAvailable && streamsWebSocketEnabled) warmEncryptedRpc();
      cloudAttachDroppedSuspectCheckpoint = false;
      let dualCloudTransport: ReturnType<typeof createStreamsDurableTransport> | null = null;
      try {
        // addTransport joins routed rooms but does not await their catch-up
        // (per-room first sync stays observable on each cloud binding).
        if (isMetaRemoteCursorBypassActive()) {
          await dropSuspectMetaCheckpointBeforeAttach(streamsBaseUrl);
          cloudAttachDroppedSuspectCheckpoint = true;
        }
        dualCloudTransport = createStreamsDurableTransport(provider, streamsBaseUrl);
        await repo.addTransport('cloud', dualCloudTransport, {
          ephemeral: true,
          forwardingPolicy: {
            delayFromTransports: {
              local: 15_000,
            },
          },
        });
        countCloudStream();
        if (disposePromise || !authToken || !transportAttached) {
          await removeCloudTransport(dualCloudTransport);
          return;
        }
        cloudStreamsTransport = dualCloudTransport;
        attachCloudMetaHealthTracker();
        cloudTransportAttached = true;
        notifyConnectionStateInputsChanged();
        console.info('createWorkspaceRuntime: cloud data plane attached', {
          workspaceId,
          elapsedMs: Date.now() - startedAt,
        });
      } catch (error) {
        cloudMetaTracker?.dispose();
        cloudMetaTracker = null;
        await Promise.all([
          presenceTransport.stop(),
          machineMonitorTransport.stop(),
          promptSuggestions.stop(),
        ]);
        await removeCloudTransport(dualCloudTransport ?? undefined);
        throw error;
      }
    })();
    cloudTransportAttachPromise = pendingAttach;
    try {
      await pendingAttach;
    } finally {
      if (cloudTransportAttachPromise === pendingAttach) {
        cloudTransportAttachPromise = null;
      }
    }
  };

  const detachCloudPlaneTransport = async (): Promise<void> => {
    const previousDetach = cloudTransportDetachPromise;
    const providerToClose = streamsTokenProvider;
    const providerAbortToClose = streamsTokenAbort;
    const encryptedDispatchToClose = encryptedDispatch;
    streamsTokenProvider = null;
    streamsTokenAbort = null;
    streamsTokenAuthCallback = null;
    streamsWebSocketAuth = null;
    lastStreamsToken = undefined;
    encryptedDispatch = undefined;
    providerAbortToClose?.abort();
    const pendingDetach = (async () => {
      try {
        if (previousDetach) {
          await previousDetach.catch(() => undefined);
        }
        const pendingAttach = cloudTransportAttachPromise;
        if (pendingAttach) {
          await pendingAttach.catch(() => undefined);
        }
        if (!authToken || disposePromise !== null) {
          await Promise.allSettled(
            [...activeRoostReplicas].map((replica) => replica.suspendSync())
          );
        }
        cloudReconnectLoop?.stop();
        cloudMetaTracker?.dispose();
        cloudMetaTracker = null;
        cloudAttachDroppedSuspectCheckpoint = false;
        await Promise.all([
          presenceTransport.stop(),
          machineMonitorTransport.stop(),
          promptSuggestions.stop(),
        ]);
        acceptCloudPresence({});
        if (transportAttached) {
          await removeCloudTransport();
        }
        cloudTransportAttached = false;
        notifyConnectionStateInputsChanged();
        for (const client of machineRpcClients.values()) {
          client.stop();
        }
        machineRpcClients.clear();
        machineRpcResponseDispatcher?.stop();
        machineRpcResponseDispatcher = null;
        jsonStreamClient = null;
        machineRpcStreamsClientReady = null;
        transportStreamsBaseUrl = null;
        durableStreamsBaseUrl = null;
      } finally {
        try {
          if (encryptedDispatchToClose) {
            await encryptedDispatchToClose.close();
          }
        } finally {
          providerAbortToClose?.abort();
          providerToClose?.invalidate();
          await providerToClose?.close();
        }
      }
    })();
    cloudTransportDetachPromise = pendingDetach;
    try {
      await pendingDetach;
    } finally {
      if (cloudTransportDetachPromise === pendingDetach) {
        cloudTransportDetachPromise = null;
      }
    }
  };

  const joinAndWatchMetaRoom = async (syncPhase: 'initial' | 'recovery') => {
    if (metaSub) {
      return;
    }
    initialMetaSyncCompleted = false;
    initialMetaSyncFailed = false;
    metaFirstSyncRecovery = null;
    // Fresh tracker per join cycle: stale status/first-sync state from a
    // previous transport attach must never leak into this one. Registered in
    // roomSyncRegistry so meta health feeds the reconnect loop like any room.
    metaTracker?.dispose();
    const currentMetaTracker = createTrackedRoomSyncTracker(getLoroMetaStreamId(workspaceId));
    metaTracker = currentMetaTracker;
    emitControlConnectionState();
    console.debug('Joining repo meta room', { workspaceId });
    const generation = webAttachGeneration;
    const joinStartedAt = Date.now();
    const joinCursorBypassed = isMetaRemoteCursorBypassActive();
    try {
      const joined = await repo.joinMetaRoom();
      if (disposePromise || generation !== webAttachGeneration) {
        joined.unsubscribe();
        return;
      }
      metaSub = joined;
      for (const wake of sessionReaderWakeListeners) wake();
      if (cloudTransportAttached) {
        attachCloudMetaHealthTracker();
      }
    } catch (error) {
      if (disposePromise || generation !== webAttachGeneration) return;
      initialMetaSyncCompleted = false;
      initialMetaSyncFailed = true;
      currentMetaTracker.markFirstSyncFailed();
      emitAnalytics('workspace/meta_sync_failed', {
        reason_code: classifyMetaSyncReason(error),
        error_name: error instanceof Error ? error.name : 'unknown',
        meta_room_status: 'error',
        cursor_bypassed: joinCursorBypassed,
        duration_ms: Date.now() - joinStartedAt,
        phase: syncPhase,
      });
      console.error('Failed to join repo meta room', {
        workspaceId,
        elapsedMs: Date.now() - joinStartedAt,
        status: 'error',
        error,
      });
      void invalidateMetaRemoteCursor('Failed to join repo meta room', error);
      notifyConnectionStateInputsChanged();
      return;
    }
    // Meta readiness is a per-plane selection: the offline-capable local
    // binding on Electron, the cloud binding on Web. The aggregate members
    // would throw on the dual-homed Electron meta room by design; staleness
    // checks below keep comparing the aggregate join handle.
    const currentMetaAggregate = metaSub;
    const currentMetaSub = metaSub.subscription(electronLocalDataPlane ? 'local' : 'cloud');
    currentMetaTracker.attach(currentMetaSub);
    console.debug('Repo meta room join returned', { workspaceId, status: currentMetaSub.status });
    detachMetaRoomStatusListener?.();
    const watchMetaFirstSync = (
      failureMessage: string,
      timeoutMessage: string,
      watchPhase: 'initial' | 'recovery'
    ): Promise<void> => {
      const startedAt = Date.now();
      const watchCursorBypassed = isMetaRemoteCursorBypassActive();
      const firstSyncPromise = currentMetaSub.firstSyncedWithRemote;
      // Each watch invocation reports exactly one terminal meta-sync outcome.
      // The success/failure handlers and the timeout race can otherwise both
      // fire (e.g. slow reject after a timeout), so guard double-emit here.
      let metaSyncOutcomeReported = false;
      console.info('createWorkspaceRuntime: waiting for repo meta room first remote sync', {
        workspaceId,
        status: currentMetaSub.status,
        timeoutMs: META_FIRST_SYNC_TIMEOUT_MS,
      });
      void firstSyncPromise
        .then(() => {
          if (disposePromise || metaSub !== currentMetaAggregate) {
            return;
          }
          initialMetaSyncCompleted = true;
          initialMetaSyncFailed = false;
          resumePendingInputs?.();
          currentMetaTracker.markFirstSynced();
          // Dual watches its local binding here; its marker is cleared by the
          // cloud Meta binding instead (attachCloudMetaHealthTracker).
          if (suspectMetaCheckpointDropped && !electronLocalDataPlane) {
            clearMetaRemoteCursorBypass();
          }
          // Claim the single-outcome slot on success so a later transient
          // failure can't emit a false meta_sync_failed/timed_out. The success
          // event itself was removed as low-value (high volume, no churn signal).
          metaSyncOutcomeReported = true;
          console.info('createWorkspaceRuntime: repo meta room first remote sync completed', {
            workspaceId,
            elapsedMs: Date.now() - startedAt,
            status: currentMetaSub.status,
          });
          notifyConnectionStateInputsChanged();
          workspaceMetaFirstSynced = true;
          scheduleStartupAcpCapabilitiesRefresh();
          // Start background eager-sync only after the meta room has synced, so
          // session prefetches never compete with the meta room's first join
          // (liveness invariant). Idempotent across recovery re-syncs.
          startBackgroundSyncCoordinator();
          if (!electronLocalDataPlane) {
            sessionStreamGcScheduler?.notifyMetaSynced();
          }
        })
        .catch((error: unknown) => {
          if (disposePromise || metaSub !== currentMetaAggregate || initialMetaSyncCompleted) {
            return;
          }
          initialMetaSyncCompleted = false;
          initialMetaSyncFailed = true;
          currentMetaTracker.markFirstSyncFailed();
          if (!metaSyncOutcomeReported) {
            metaSyncOutcomeReported = true;
            emitAnalytics('workspace/meta_sync_failed', {
              reason_code: classifyMetaSyncReason(error),
              error_name: error instanceof Error ? error.name : 'unknown',
              meta_room_status: currentMetaSub.status,
              cursor_bypassed: watchCursorBypassed,
              duration_ms: Date.now() - startedAt,
              phase: watchPhase,
            });
          }
          console.error(failureMessage, {
            workspaceId,
            elapsedMs: Date.now() - startedAt,
            status: currentMetaSub.status,
            error,
          });
          void invalidateMetaRemoteCursor(failureMessage, error);
          notifyConnectionStateInputsChanged();
        });

      // Liveness invariant: meta room remote sync must either complete or enter
      // a reconnectable state within a bounded time. The local task list may be
      // readable from IndexedDB, but durable Loro Streams sync cannot stay stuck
      // behind that local state forever.
      return withTimeout(
        firstSyncPromise,
        META_FIRST_SYNC_TIMEOUT_MS,
        `${timeoutMessage} after ${META_FIRST_SYNC_TIMEOUT_MS}ms`
      ).catch((error: unknown) => {
        if (
          !isTimeoutError(error) ||
          disposePromise ||
          metaSub !== currentMetaAggregate ||
          initialMetaSyncCompleted
        ) {
          return;
        }
        initialMetaSyncCompleted = false;
        initialMetaSyncFailed = true;
        currentMetaTracker.markFirstSyncFailed();
        if (!metaSyncOutcomeReported) {
          metaSyncOutcomeReported = true;
          emitAnalytics('workspace/meta_sync_timed_out', {
            timeout_ms: META_FIRST_SYNC_TIMEOUT_MS,
            meta_room_status: currentMetaSub.status,
            cursor_bypassed: watchCursorBypassed,
            duration_ms: Date.now() - startedAt,
            phase: watchPhase,
          });
        }
        void invalidateMetaRemoteCursor(timeoutMessage, error);
        console.warn(timeoutMessage, {
          workspaceId,
          timeoutMs: META_FIRST_SYNC_TIMEOUT_MS,
          elapsedMs: Date.now() - startedAt,
          status: currentMetaSub.status,
          error,
        });
        notifyConnectionStateInputsChanged();
      });
    };
    const retryMetaFirstSyncAfterReconnect = () => {
      if (initialMetaSyncCompleted || metaFirstSyncRecovery) {
        return;
      }

      initialMetaSyncFailed = false;
      const recovery = watchMetaFirstSync(
        'Failed to recover repo meta room sync',
        'Timed out waiting for repo meta room sync recovery',
        'recovery'
      ).finally(() => {
        if (metaFirstSyncRecovery === recovery) {
          metaFirstSyncRecovery = null;
        }
      });
      metaFirstSyncRecovery = recovery;
    };
    // Meta-specific first-sync recovery policy (timeout + analytics + cursor
    // invalidation). Plain health mirroring lives in currentMetaTracker.
    detachMetaRoomStatusListener = currentMetaSub.onStatusChange((status) => {
      if (disposePromise || metaSub !== currentMetaAggregate) {
        return;
      }
      console.info('createWorkspaceRuntime: repo meta room status changed', {
        workspaceId,
        status,
        initialMetaSyncCompleted,
        initialMetaSyncFailed,
      });
      if (status === 'joined') {
        if (initialMetaSyncCompleted) {
          initialMetaSyncFailed = false;
        } else if (initialMetaSyncFailed) {
          retryMetaFirstSyncAfterReconnect();
        }
      }
      notifyConnectionStateInputsChanged();
    });
    void watchMetaFirstSync(
      'Failed to sync repo meta room',
      'Timed out waiting for repo meta room initial sync',
      syncPhase
    );
  };

  const ensureMetaRoomSynced = async (
    syncPhase: 'initial' | 'recovery' = 'initial'
  ): Promise<void> => {
    if (metaSub) {
      return;
    }
    if (repo.metadataMode === 'external') {
      initialMetaSyncCompleted = true;
      initialMetaSyncFailed = false;
      resumePendingInputs?.();
      workspaceMetaFirstSynced = true;
      notifyConnectionStateInputsChanged();
      scheduleStartupAcpCapabilitiesRefresh();
      return;
    }
    if (metaRoomJoinPromise) {
      await metaRoomJoinPromise;
      // A join retired by sign-out cannot supply the replacement generation.
      if (!disposePromise && transportAttached && !metaSub) {
        await ensureMetaRoomSynced(syncPhase);
      }
      return;
    }

    const pendingJoin = joinAndWatchMetaRoom(syncPhase);
    metaRoomJoinPromise = pendingJoin;
    try {
      await pendingJoin;
    } finally {
      if (metaRoomJoinPromise === pendingJoin) {
        metaRoomJoinPromise = null;
      }
    }
  };

  const restartDurableTransportForMetaSyncRecovery = async (reason: string): Promise<void> => {
    const startedAt = Date.now();
    console.warn('createWorkspaceRuntime: restarting durable transport for meta room recovery', {
      workspaceId,
      reason,
      metaSyncState: metaSyncState(),
      initialMetaSyncCompleted,
      initialMetaSyncFailed,
    });

    await invalidateMetaRemoteCursor(reason, new Error(reason));
    await teardownTransport({
      stopPresence: false,
      stopRpcClients: false,
      resetStreamsClient: false,
      invalidateTokenProvider: false,
    });
    if (disposePromise || !authToken) {
      console.info('createWorkspaceRuntime: skipped meta room recovery after teardown', {
        workspaceId,
        reason,
        disposed: !!disposePromise,
        hasAuthToken: !!authToken,
      });
      return;
    }

    if (!(await attachWebDurableTransportUnlessSuperseded({ startPresence: false }))) {
      return;
    }
    if (disposePromise) {
      return;
    }
    await ensureMetaRoomSynced('recovery');
    if (disposePromise) {
      return;
    }
    console.warn('createWorkspaceRuntime: durable transport restarted for meta room recovery', {
      workspaceId,
      reason,
      elapsedMs: Date.now() - startedAt,
    });
  };

  let authAdmissionGeneration = 0;
  let authAdmissionAbort: AbortController | null = null;
  const setAuthToken = async (token: string | null) => {
    if (token !== authToken) streamsV3?.setToken(null);
    const generation = ++authAdmissionGeneration;
    authAdmissionAbort?.abort(AUTH_SUPERSEDED_ABORT_REASON);
    authAdmissionAbort = null;
    if (token && deps.waitForContentAdmission) {
      const admission = new AbortController();
      authAdmissionAbort = admission;
      try {
        await waitForContentAdmission(admission.signal);
      } finally {
        if (authAdmissionAbort === admission) authAdmissionAbort = null;
      }
    }
    if (generation !== authAdmissionGeneration) return;
    if (disposePromise) {
      return;
    }
    if (token && deps.waitForContentAdmission && electronLocalDataPlane && !transportAttached) {
      await ensureLocalTransport();
      if (generation !== authAdmissionGeneration || disposePromise) return;
    }
    const nextAuthToken = token && token !== '' ? token : null;
    streamsV3?.setToken(nextAuthToken);
    const previousAuthToken = authToken;
    authTokenResolved = true;
    if (previousAuthToken === nextAuthToken) {
      notifyAuthTokenWaiters();
      if (nextAuthToken === null && activeRoostReplicas.size > 0) {
        await Promise.allSettled([...activeRoostReplicas].map((replica) => replica.suspendSync()));
      }
      console.debug('createWorkspaceRuntime: auth token unchanged', {
        workspaceId,
        hasAuthToken: !!nextAuthToken,
      });
      if (electronLocalDataPlane && nextAuthToken && !cloudTransportAttached) {
        try {
          await attachCloudPlaneTransport();
        } finally {
          cloudReconnectLoop?.update();
        }
      } else if (
        !electronLocalDataPlane &&
        nextAuthToken !== null &&
        webTransportAttachPending !== null
      ) {
        // The same token re-announced after a failed attach is a retry signal.
        webAttachReconnectLoop?.trigger('token-refresh');
      }
      return;
    }
    console.info('createWorkspaceRuntime: auth token changed', {
      workspaceId,
      hadAuthToken: !!previousAuthToken,
      hasAuthToken: !!nextAuthToken,
    });
    authToken = nextAuthToken;
    emitControlConnectionState();

    if (electronLocalDataPlane) {
      notifyAuthTokenWaiters();
      if (authToken === null) {
        await detachCloudPlaneTransport();
        console.info('createWorkspaceRuntime: auth token cleared; cloud data plane stopped', {
          workspaceId,
        });
        return;
      }
      for (const replica of activeRoostReplicas) replica.refresh();
      if (previousAuthToken && cloudTransportAttached) {
        cloudReconnectLoop?.trigger('token-refresh');
        if (encryptedRpcWarmEnabled) warmEncryptedRpc();
        return;
      }
      try {
        await attachCloudPlaneTransport();
      } finally {
        cloudReconnectLoop?.update();
      }
      return;
    }
    if (previousAuthToken && nextAuthToken && transportAttached) {
      notifyAuthTokenWaiters();
      for (const replica of activeRoostReplicas) replica.refresh();
      console.info(
        'createWorkspaceRuntime: auth token refreshed; keeping durable transport attached',
        {
          workspaceId,
          hasMetaRoom: !!metaSub,
          initialMetaSyncCompleted,
          initialMetaSyncFailed,
        }
      );
      notifyConnectionStateInputsChanged();
      // A fresh token is a hard reconnect signal: connections that died on 401
      // while the old token was stale (e.g. wake after a long sleep) can only
      // recover now. The forced run is immediate but remains part of the same
      // recovery episode, so repeated rotations cannot erase its backoff.
      localReconnectLoop?.trigger('token-refresh');
      if (encryptedRpcWarmEnabled) warmEncryptedRpc();
      return;
    }

    if (authToken === null) {
      notifyAuthTokenWaiters();
    }
    try {
      await teardownTransport();
    } catch (error) {
      if (isDestroyedError(error)) {
        return;
      }
      throw error;
    }
    if (disposePromise) {
      notifyAuthTokenWaiters();
      return;
    }

    if (authToken === null) {
      console.info('createWorkspaceRuntime: auth token cleared; durable transport stopped', {
        workspaceId,
      });
      return;
    }

    notifyAuthTokenWaiters();
    for (const replica of activeRoostReplicas) replica.refresh();

    deps.onControlConnectionStateChange?.('connecting');
    if (!(await attachWebDurableTransportUnlessSuperseded({ startPresence: true }))) {
      return;
    }
    if (disposePromise) {
      return;
    }

    await ensureMetaRoomSynced();
    if (disposePromise) {
      return;
    }
  };

  let sendLocalMachineId: MachineId | null = null;
  function isLocalControlMachine(machineId: MachineId) {
    return machineId === sendLocalMachineId;
  }
  const setLocalMachineId = (machineId: MachineId | null) => {
    const changed = sendLocalMachineId !== machineId;
    sendLocalMachineId = machineId;
    targetRouter.setLocalMachineId(machineId);
    if (changed) resumePendingInputs?.();
  };

  // Presence (Ephemeral Stream) health lives in the same registry as durable
  // rooms so hasReconnectableProblem() and the reconnect loop cover it — the
  // ephemeral read loop terminates on non-retriable errors (e.g. 401 after a
  // long sleep) and can only be revived by restarting the transport. The
  // `presence:` key namespace never collides with durable room ids. The
  // control connection indicator stays meta-room-only: it never reads this
  // registry (see resolveControlConnectionState). Registered here (not next to
  // the registry) because subscribeSyncState fires synchronously on track and
  // must not run before notifyConnectionStateInputsChanged's dependencies
  // initialize.
  const presenceSyncRoomId = `presence:${workspaceId}`;
  const untrackPresenceSync = roomSyncRegistry.track({
    roomId: presenceSyncRoomId,
    getSyncState: () => presenceTransport.getSyncState(),
    subscribeSyncState: (listener) => presenceTransport.subscribeSyncState(listener),
    needsReconnect: () => presenceTransport.needsReconnect(),
  });
  // UI liveness reads the display state: a clean SSE recycle briefly reports
  // 'reconnecting' while the retained snapshot still speaks for every machine.
  // The room registry above keeps the raw state so recovery is never delayed.
  const unsubscribePresenceSyncState = deps.onPresenceSyncStateChange
    ? presenceTransport.subscribeDisplaySyncState(deps.onPresenceSyncStateChange)
    : null;
  const machineMonitorSyncRoomId = `machine-monitor:${workspaceId}`;
  const untrackMachineMonitorSync = roomSyncRegistry.track({
    roomId: machineMonitorSyncRoomId,
    getSyncState: () => machineMonitorTransport.getSyncState(),
    subscribeSyncState: (listener) => machineMonitorTransport.subscribeSyncState(listener),
    needsReconnect: () => machineMonitorTransport.needsReconnect(),
  });

  const promptSuggestionSyncRoomId = `prompt-suggestions:${workspaceId}`;
  const untrackPromptSuggestionSync = roomSyncRegistry.track({
    roomId: promptSuggestionSyncRoomId,
    getSyncState: () => promptSuggestions.getSyncState(),
    subscribeSyncState: (listener) => promptSuggestions.subscribeSyncState(listener),
    needsReconnect: () => promptSuggestions.needsReconnect(),
  });

  if (cloudPlaneEnabled && !electronLocalDataPlane) {
    webAttachReconnectLoop = createLocalReconnectLoop({
      canRun: () =>
        disposePromise === null && authToken !== null && !transportAttached && isBrowserOnline(),
      hasProblem: () => webTransportAttachPending !== null,
      reconnect: async () => {
        const pending = webTransportAttachPending;
        // canRun() already excludes a disposed runtime.
        if (pending === null || transportAttached) {
          return;
        }
        deps.onControlConnectionStateChange?.('connecting');
        if (!(await attachWebDurableTransportUnlessSuperseded(pending))) {
          return;
        }
        if (disposePromise) {
          return;
        }
        await ensureMetaRoomSynced('recovery');
      },
      onStateChange: () => {},
      onError: (error) => {
        console.warn('createWorkspaceRuntime: durable transport attach retry failed', {
          workspaceId,
          error,
        });
      },
    });
  }

  localReconnectLoop = createLocalReconnectLoop({
    canRun: canRunLocalReconnect,
    hasProblem: hasReconnectableProblem,
    reconnect: async ({ force, triggerReason, verifyLive }) => {
      const startedAt = Date.now();
      // Reconcile is diff-driven: healthy connections are never torn down.
      // Durable rooms go through repo.reconnect(), which internally revives
      // only dead room sessions, so it also runs on force triggers where a
      // room may be dead without the registry knowing (adapter-level status
      // can stay "connected" while individual room sessions are gone).
      // Presence restart is a real teardown. Do it for known terminal states,
      // and for browser wake/online edges when the ephemeral stream looks stale
      // or stuck in a non-synced state.
      const managesEphemeral = !electronLocalDataPlane && streamsPlane.kind === 'renderer-streams';
      const presenceProblem = managesEphemeral && presenceTransport.needsReconnect();
      const machineMonitorProblem =
        managesEphemeral &&
        (machineMonitorTransport.needsReconnect() || promptSuggestions.needsReconnect());
      const restartPresenceForWake =
        managesEphemeral &&
        force &&
        (triggerReason === 'visibility-wake' || triggerReason === 'network-online') &&
        presenceTransport.shouldRestartOnExternalWake();
      const restartMachineMonitorForWake =
        managesEphemeral &&
        force &&
        (triggerReason === 'visibility-wake' || triggerReason === 'network-online') &&
        (machineMonitorTransport.shouldRestartOnExternalWake() ||
          promptSuggestions.shouldRestartOnExternalWake());
      const durableProblemRooms = roomSyncRegistry.listNeedsReconnect(
        (roomId) =>
          roomId !== presenceSyncRoomId &&
          roomId !== machineMonitorSyncRoomId &&
          roomId !== promptSuggestionSyncRoomId &&
          (!electronLocalDataPlane || isLocalHealthRoom(roomId))
      );
      const durableProblem = durableProblemRooms.length > 0;
      const reason =
        initialMetaSyncFailed && !initialMetaSyncCompleted
          ? 'initial-meta-sync-failed'
          : 'room-reconnect-signal';
      console.info('createWorkspaceRuntime: reconnect attempt started', {
        workspaceId,
        reason,
        triggerReason,
        force,
        durableProblem,
        // Name the broken rooms (bounded) so a reconnect storm is attributable
        // to a specific room instead of a bare boolean.
        durableProblemRooms: durableProblemRooms.slice(0, 8),
        durableProblemRoomCount: durableProblemRooms.length,
        presenceProblem,
        machineMonitorProblem,
        restartPresenceForWake,
        restartMachineMonitorForWake,
        metaSyncState: metaSyncState(),
        initialMetaSyncCompleted,
        initialMetaSyncFailed,
      });
      if (force || durableProblem) {
        try {
          await releaseIdleDocumentStoresBeforeReconnect();
        } catch (error) {
          console.warn('createWorkspaceRuntime: failed to release idle stores before reconnect', {
            workspaceId,
            error,
          });
        }
        if (initialMetaSyncFailed && !initialMetaSyncCompleted && !electronLocalDataPlane) {
          if (streamsPlane.kind === 'renderer-streams') {
            await restartDurableTransportForMetaSyncRecovery(reason);
          }
        } else if (electronLocalDataPlane || streamsPlane.kind === 'renderer-streams') {
          const shouldVerifyLive =
            !electronLocalDataPlane && force && streamsWebSocketEnabled && Boolean(verifyLive);
          await repo.reconnect(
            electronLocalDataPlane
              ? { transportIds: ['local'], resetBackoff: force }
              : { resetBackoff: force, ...(shouldVerifyLive ? { verifyLive: true } : {}) }
          );
          // A failed repo-level meta attach leaves no subscription for
          // repo.reconnect() to revive. Rejoin it through the same recovery
          // episode instead of letting auth refresh start a new initial sync.
          if (!metaSub && !disposePromise) {
            await ensureMetaRoomSynced('recovery');
          }
        }
      }
      if (
        managesEphemeral &&
        (presenceProblem ||
          restartPresenceForWake ||
          machineMonitorProblem ||
          restartMachineMonitorForWake) &&
        !disposePromise &&
        transportAttached &&
        streamsTokenProvider
      ) {
        console.info(
          'createWorkspaceRuntime: restarting ephemeral transports after reconnect signal',
          {
            workspaceId,
            triggerReason,
            presenceProblem,
            restartPresenceForWake,
            presenceSyncState: presenceTransport.getSyncState(),
            machineMonitorSyncState: machineMonitorTransport.getSyncState(),
          }
        );
        await Promise.all([
          presenceTransport.stop({ retainSnapshot: true }),
          machineMonitorTransport.stop(),
          promptSuggestions.stop(),
        ]);
        // Re-check: teardownTransport() may have run while stop() awaited.
        if (!disposePromise && transportAttached && streamsTokenProvider) {
          startPresenceTransport();
        }
      }
      console.info('createWorkspaceRuntime: reconnect attempt completed', {
        workspaceId,
        reason,
        triggerReason,
        force,
        elapsedMs: Date.now() - startedAt,
        metaSyncState: metaSyncState(),
        initialMetaSyncCompleted,
        initialMetaSyncFailed,
        presenceSyncState: presenceTransport.getSyncState(),
      });
    },
    onStateChange: emitControlConnectionState,
    onError: (error) => {
      console.warn('createWorkspaceRuntime: reconnect attempt failed', {
        workspaceId,
        metaSyncState: metaSyncState(),
        initialMetaSyncCompleted,
        initialMetaSyncFailed,
        error,
      });
    },
  });

  if (electronLocalDataPlane && cloudPlaneEnabled) {
    const cloudRoomRecovery = createCloudRoomRecovery({
      listRooms: () => repo.transportRooms('cloud'),
      reconnect: (force, verifyLive) =>
        repo.reconnect({
          transportIds: ['cloud'],
          resetBackoff: force,
          ...(verifyLive ? { verifyLive: true } : {}),
        }),
      isClosing: () => !!disposePromise,
      rejoin: (entry) =>
        rejoinTrackedRoomBinding(entry.subscription, `room=${entry.room.kind}:${entry.room.id}`),
    });
    cloudReconnectLoop = createLocalReconnectLoop({
      canRun: canRunCloudReconnect,
      hasProblem: () => {
        cloudRoomRecovery.update();
        return hasCloudReconnectableProblem();
      },
      getRetryDelayMs: (defaultDelayMs) => {
        const roomDelayMs = cloudRoomRecovery.getRetryDelayMs(defaultDelayMs);
        return !cloudTransportAttached ||
          (streamsPlane.kind === 'renderer-streams' &&
            (presenceTransport.needsReconnect() ||
              machineMonitorTransport.needsReconnect() ||
              promptSuggestions.needsReconnect()))
          ? Math.min(defaultDelayMs, roomDelayMs)
          : roomDelayMs;
      },
      reconnect: async ({ force, triggerReason, verifyLive }) => {
        if (!cloudTransportAttached) {
          await attachCloudPlaneTransport();
          return;
        }
        if (streamsPlane.kind !== 'renderer-streams') {
          return;
        }
        const durableProblemRooms = roomSyncRegistry.listNeedsReconnect(
          (roomId) =>
            roomId !== presenceSyncRoomId &&
            roomId !== machineMonitorSyncRoomId &&
            roomId !== promptSuggestionSyncRoomId &&
            isCloudHealthRoom(roomId)
        );
        // Registry-invisible failures on dual-homed rooms; the member rejoin
        // below re-exports the delta from the server-known version, so pending
        // local ops flush with it.
        const cloudMemberProblemRooms = listCloudTransportProblemRooms();
        const restartPresence =
          presenceTransport.needsReconnect() ||
          (force &&
            (triggerReason === 'visibility-wake' || triggerReason === 'network-online') &&
            presenceTransport.shouldRestartOnExternalWake());
        const restartMachineMonitor =
          machineMonitorTransport.needsReconnect() ||
          promptSuggestions.needsReconnect() ||
          (force &&
            (triggerReason === 'visibility-wake' || triggerReason === 'network-online') &&
            (machineMonitorTransport.shouldRestartOnExternalWake() ||
              promptSuggestions.shouldRestartOnExternalWake()));

        if (force || durableProblemRooms.length > 0 || cloudMemberProblemRooms.length > 0) {
          const shouldVerifyLive = force && streamsWebSocketEnabled && Boolean(verifyLive);
          await cloudRoomRecovery.recover(
            force,
            shouldVerifyLive ? { verifyLive: true } : undefined
          );
        }
        if (
          (restartPresence || restartMachineMonitor) &&
          !disposePromise &&
          cloudTransportAttached &&
          streamsTokenProvider
        ) {
          await Promise.all([
            presenceTransport.stop({ retainSnapshot: true }),
            machineMonitorTransport.stop(),
            promptSuggestions.stop(),
          ]);
          if (!disposePromise && cloudTransportAttached && streamsTokenProvider) {
            startPresenceTransport();
          }
        }
      },
      onStateChange: () => {},
      onError: (error) => {
        console.warn('createWorkspaceRuntime: cloud data-plane reconnect failed', {
          workspaceId,
          error,
        });
      },
    });
  }

  const ensureDocStream = async (roomId: string): Promise<void> => {
    // The protected Repo creates the stream from its encrypted room session in
    // the background. Local session acceptance never needs network or an empty
    // standalone document writer. The native engine does the same.
    if (protectedContent || nativeMeta) return;
    requirePlaintextWorkspaceStreamsContent(deps.content);
    if (electronLocalDataPlane) {
      const plane = await targetRouter.prepareDocTarget(roomId);
      if (plane === 'local' || !cloudPlaneEnabled) {
        return;
      }
      await attachCloudPlaneTransport();
    }
    await transportReady.promise;
    const provider = streamsTokenProvider;
    if (!provider) {
      throw new Error('Loro Streams token provider not ready');
    }

    const streamId = getLoroStreamIdForDocId(workspaceId, roomId);
    const streamsBaseUrl = transportStreamsBaseUrl ?? getStreamsBaseUrlForProvider(provider);

    const attemptCreate = async (): Promise<void> => {
      const transport = createStreamsCrdt({
        streamUrl: createLoroStreamUrl({
          bucketId: LORO_STREAMS_BUCKET_ID,
          streamId,
          baseUrl: streamsBaseUrl,
        }),
        webSocket: 'disabled',
        fetch: createStreamsAttribution(rendererStreamsHost(), {
          target: streamsBaseUrl,
          shardUrls: getLoroStreamsShardUrls(
            streamsBaseUrl,
            getStreamsShardHostSuffixForProvider(provider)
          ),
        }).fetch,
        auth: provider.createAuthCallback(),
        adapter: createLoroDocAdapter(new LoroDoc()),
        shardUrls:
          getLoroStreamsShardUrls(streamsBaseUrl, getStreamsShardHostSuffixForProvider(provider)) ??
          'disabled',
        snapshotCodec: streamsSnapshotCodec,
      });
      try {
        // New session docs create the remote stream before any room join.
        // This avoids paying the stream_not_found fallback/retry path on first open.
        const created = await withTimeout(
          transport.createStream(),
          DOC_STREAM_CREATE_TIMEOUT_MS,
          `Timeout creating Loro doc stream (room=${roomId})`
        );
        if (!created.ok) {
          throw new Error(
            `Failed to create Loro doc stream: ${formatTransportError(created.error)}`
          );
        }
      } finally {
        await transport.close().catch(() => {});
      }
    };

    // Machines joining the session doc room depend on this stream existing; a
    // transient create failure used to be dropped silently, leaving the CLI's
    // join retries to hit stream_not_found until the pending-turn wait expired.
    const maxAttempts = 3;
    for (let attempt = 1; ; attempt += 1) {
      try {
        await attemptCreate();
        return;
      } catch (error) {
        if (attempt >= maxAttempts) {
          throw error;
        }
        console.warn('Retrying Loro doc stream creation', { roomId, attempt, error });
        await new Promise((resolve) => setTimeout(resolve, 1_000 * attempt));
      }
    }
  };

  /**
   * Create a session store that can read local data immediately (offline-first).
   * Remote sync is deferred until transport is ready (workspaceId is set).
   */
  const eagerSyncScope = workspaceId;
  const materializedSessionIds = new Set<SessionId>();
  // The engine already keeps every Session on disk; a page-side copy would sync it twice.
  const prefetchesSessions =
    !protectedContent && !nativeMeta && !hasCanonicalLocalWorkspaceTransport();
  eagerSyncWorkerClient = !prefetchesSessions
    ? null
    : createEagerSyncWorkerClient({
        content: { mode: deps.content.mode },
        workspaceId,
        scope: eagerSyncScope,
        authorizationScope: deps.accountId ?? `local:${workspaceId}`,
        localConnection: createLocalLoroDataPlaneConnection,
        resolveTransport: async (roomId) => {
          await targetRouter.prepareDocTarget(roomId);
          const plane = targetRouter.getReadinessTransportForRoom({ kind: 'doc', id: roomId });
          if (plane === 'local') return { plane: 'local' };
          if (!cloudPlaneEnabled || !streamsTokenProvider) {
            throw new Error('Eager-sync cloud transport unavailable');
          }
          // Prime endpoint-derived routing before handing the transport to the worker.
          await streamsTokenProvider.getToken();
          // Match the mounted foreground transport. `transportStreamsBaseUrl`
          // records the endpoint selected when that transport was attached.
          const baseUrl =
            durableStreamsBaseUrl ??
            transportStreamsBaseUrl ??
            getStreamsBaseUrlForProvider(streamsTokenProvider);
          return {
            plane: 'cloud',
            streamUrl: getWorkspaceDocStreamUrl(workspaceId, roomId, baseUrl),
            shardUrls: getLoroStreamsShardUrls(
              baseUrl,
              getStreamsShardHostSuffixForProvider(streamsTokenProvider)
            ),
          };
        },
        auth: async (context) => {
          if (!cloudPlaneEnabled || !streamsTokenAuthCallback) return undefined;
          return streamsTokenAuthCallback(context);
        },
      });

  const awaitSessionReaderMetadata = (
    roomId: string,
    doc: LoroDoc
  ): Promise<{ historyBackend?: SessionHistoryBackendKind; machineId?: MachineId }> => {
    // A persisted Loro history is enough to read a legacy session offline. An
    // empty provisional control doc is not evidence that its backend is Loro.
    const legacyHistory = doc.getByPath('history');
    // A removed experimental marker can veto legacy fallback, never publish history.
    const hasRetiredRoostMarker = doc.getByPath('roostHistoryCursor/cursor') !== undefined;
    const hasLegacyHistory =
      legacyHistory instanceof LoroList && legacyHistory.length > 0 && !hasRetiredRoostMarker;
    return new Promise((resolve, reject) => {
      let meta: { historyBackend?: SessionHistoryBackendKind; machineId?: MachineId } = {};
      let exists = false;
      let settled = false;
      let unsubscribe = () => {};
      const readyBindings = new Set<unknown>();
      const watchedBindings = new Set<unknown>();
      const waitAbort = new AbortController();
      const bindingListeners = new Map<unknown, () => void>();
      const bindingChanges = new Set<unknown>();
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        waitAbort.abort();
        unsubscribe();
        for (const stop of bindingListeners.values()) stop();
        bindingListeners.clear();
        sessionReaderWakeListeners.delete(evaluate);
        sessionReaderAbort.signal.removeEventListener('abort', aborted);
        if (error) reject(error);
        else resolve(meta);
      };
      const aborted = () => finish(new Error('Runtime disposed'));
      const evaluate = () => {
        if (settled) return;
        if (sessionReaderAbort.signal.aborted) {
          aborted();
          return;
        }
        if (meta.historyBackend) {
          if (meta.historyBackend !== 'roost' || meta.machineId) finish();
          return;
        }
        if (hasLegacyHistory) {
          finish();
          return;
        }
        if (meta.machineId) targetRouter.observeDocMeta(roomId, meta);
        // The local Meta binding cannot establish the identity of a foreign
        // cloud session in a dual runtime. Select the session's actual plane.
        const plane = targetRouter.getReadinessTransportForRoom({ kind: 'doc', id: roomId });
        const binding = metaSub?.subscription(plane);
        if (!binding) return;
        if (!bindingListeners.has(binding))
          bindingListeners.set(
            binding,
            binding.onStatusChange(() => {
              if (watchedBindings.has(binding)) bindingChanges.add(binding);
              evaluate();
            })
          );
        if (readyBindings.has(binding)) {
          if (exists && meta.machineId && !hasRetiredRoostMarker) finish();
          // Restoration is a completed barrier, not a polling loop. Missing
          // identity is woken by metadata/route events; a known Roost cursor
          // cannot turn into a legacy identity merely because Meta is late.
          return;
        }
        if (watchedBindings.has(binding)) return;
        watchedBindings.add(binding);
        void binding.waitFor({ phase: 'restored', signal: waitAbort.signal }).then(
          (result) => {
            watchedBindings.delete(binding);
            if (result.status === 'complete') {
              readyBindings.add(binding);
              evaluate();
            } else if (bindingChanges.delete(binding)) evaluate();
          },
          () => {
            watchedBindings.delete(binding);
          }
        );
      };
      sessionReaderWakeListeners.add(evaluate);
      sessionReaderAbort.signal.addEventListener('abort', aborted, { once: true });
      const observation = repo.observeDocs(
        (event) => {
          if (event.kind === 'doc-metadata') meta = { ...meta, ...event.patch };
          if (event.kind === 'doc-existence-changed') {
            if (event.to === 'deleted' || (event.to === 'missing' && exists)) {
              finish(new Error('Session was deleted'));
              return;
            }
            exists = event.to === 'active';
          }
          evaluate();
        },
        {
          query: { prefix: roomId },
          filter: {
            docIds: [roomId],
            kinds: ['doc-metadata', 'doc-existence-changed'],
            metadataFields: ['historyBackend', 'machineId'],
          },
        }
      );
      unsubscribe = observation.unsubscribe;
      const snapshot = observation.snapshot.find((entry) => entry.docId === roomId);
      exists = Boolean(snapshot && !snapshot.deleted);
      meta = snapshot?.meta ?? {};
      if (snapshot?.deleted) finish(new Error('Session was deleted'));
      else evaluate();
    });
  };

  const createSessionStore = async (sessionId: SessionId): Promise<SessionDocStore> => {
    const roomId = getSessionRoomId(sessionId);
    if (nativeMeta && isNativeSessionDocId(roomId) && ownsNativeDoc(roomId)) {
      // A first send with attachments navigates before its in-memory draft
      // has a Session row. Main cannot authorize a document until the writer
      // publishes the owning machine. Do not wait for delivery: the writer
      // itself needs this store as soon as it commits that metadata.
      if (pendingSends.hasPendingCreation(sessionId)) {
        await new Promise<void>((resolve, reject) => {
          const signal = sessionReaderAbort.signal;
          let settled = false;
          const finish = (error?: Error) => {
            if (settled) return;
            settled = true;
            observation.unsubscribe();
            stopPending();
            signal.removeEventListener('abort', abort);
            if (error) reject(error);
            else resolve();
          };
          const abort = () => finish(new Error('Runtime disposed'));
          const stopPending = pendingSends.subscribe(() => {
            if (pendingSends.hasPendingCreation(sessionId)) return;
            // Canonical cloud creation clears `creation` on Receipt::Accepted before
            // the separate doc-metadata observation necessarily delivers `machineId`.
            // Keep opening when the confirmed send is still active or metadata landed.
            if (pendingSends.hasSession(sessionId)) {
              finish();
              return;
            }
            void Promise.resolve(repo.getDocMeta(roomId))
              .then((found) => {
                if (found && !isLoroRepoDocDeleted(found)) finish();
                else finish(new Error('Session creation cancelled'));
              })
              .catch(() => finish(new Error('Session creation cancelled')));
          });
          const observation = repo.observeDocs(
            (event) => {
              if (event.kind === 'doc-metadata' && event.patch.machineId) finish();
              if (event.kind === 'doc-existence-changed' && event.to === 'deleted')
                finish(new Error('Session was deleted'));
            },
            { query: { prefix: roomId }, filter: { docIds: [roomId] } }
          );
          signal.addEventListener('abort', abort, { once: true });
          const row = observation.snapshot.find((entry) => entry.docId === roomId);
          if (signal.aborted) abort();
          else if (row?.deleted) finish(new Error('Session was deleted'));
          else if (row?.meta.machineId) finish();
        });
      }
      const sessionMeta = await awaitNativeSessionReaderMetadata(
        repo,
        roomId,
        sessionReaderAbort.signal
      );
      const backendKind = resolveSessionHistoryBackendKind(sessionMeta);
      if (backendKind === 'roost') {
        const machineId = sessionMeta.machineId;
        if (!machineId) {
          throw new Error(`Roost session ${sessionId} has no owning machine`);
        }
        if (protectedContent) {
          requireEncryptedRoostStreamsOwner({
            protocolCapabilities: await getMachineProtocolCapabilities(machineId),
          });
        }
        const hasCanonicalHistory =
          !protectedContent &&
          Boolean(
            getCanonicalWorkspaceTransportProvider()?.createHistoryTransport(
              deps.workspaceId,
              sessionId
            )
          );
        if (!hasCanonicalHistory && !(await isRendererNativeRoostSupported(deps.workspaceId))) {
          throw new Error(
            `Native engine host does not support Roost session ${sessionId}; update the CLI/engine`
          );
        }
        return createNativeRemoteSessionStore({
          sessionId,
          roomId,
          workspaceId: deps.workspaceId,
          historyBackend: 'roost',
          targetMachineId: machineId,
          disableCanonicalHistory: protectedContent,
          isLocalTarget: () =>
            isNativeRoostLocalTarget(machineId, sendLocalMachineId, targetRouter),
        });
      }
      return createNativeRemoteSessionStore({
        sessionId,
        roomId,
        workspaceId: deps.workspaceId,
      });
    }
    // Backend selection is part of the persisted session identity, so resolve it
    // before composing the reader even when this runtime has no injected factory.
    // That lets createConversationSession fail closed for a Roost session instead
    // of silently constructing a Loro history reader.
    // Merge bootstrap state before Repo adopts a cold document and before its
    // history reader subscribes. Existing live documents retain their identity.
    let eagerSnapshot: EagerSyncSnapshot | undefined;
    const persistedDoc = await openSessionWithSnapshot(
      repo,
      roomId,
      () =>
        readSessionBootstrapSnapshot(
          () =>
            withTimeout(
              readEagerSyncSnapshot(eagerSyncScope, roomId).then(async (entry) => {
                if (entry && (entry.scope !== eagerSyncScope || entry.roomId !== roomId))
                  return undefined;
                const snapshot = entry
                  ? new Uint8Array(await entry.snapshot.arrayBuffer())
                  : undefined;
                eagerSnapshot = entry;
                return snapshot;
              }),
              1_500,
              'Eager-sync cache read timed out'
            ),
          () => windowBootstrap?.readDocument(roomId) ?? Promise.resolve(undefined)
        ),
      async (doc) => {
        if (
          deps.content.mode !== 'plaintext' ||
          !durableStreamsBaseUrl ||
          targetRouter.getReadinessTransportForRoom({ kind: 'doc', id: roomId }) !== 'cloud'
        )
          return;
        await adoptEagerSyncCheckpoint(
          eagerSnapshot,
          eagerSyncScope,
          roomId,
          getWorkspaceDocStreamUrl(workspaceId, roomId, durableStreamsBaseUrl),
          doc,
          remoteCursorStore
        );
      }
    );
    const sessionDoc = persistedDoc.doc as LoroDoc;
    // Read metadata after the bootstrap merge. Otherwise a cold remote Roost
    // session can be composed with the legacy Loro reader before its catalog
    // row becomes visible in this Repo instance.
    let sessionMeta: { historyBackend?: SessionHistoryBackendKind; machineId?: MachineId };
    try {
      sessionMeta = await awaitSessionReaderMetadata(roomId, sessionDoc);
    } catch (error) {
      await repo.unloadDoc(roomId).catch(() => {});
      throw error;
    }

    const backendKind = resolveSessionHistoryBackendKind(sessionMeta);
    let rendererSessionDataFactory =
      protectedContent && backendKind === 'roost' ? undefined : deps.createSessionData;
    let disposeReaderObservation = () => {};
    let historySync: RoostHistorySyncState | undefined;
    const historySyncListeners = new Set<() => void>();
    let conversation: ReturnType<typeof createConversationSession>;
    try {
      if (!rendererSessionDataFactory && backendKind === 'roost') {
        const machineId = sessionMeta?.machineId;
        if (!machineId) {
          throw new Error(`Roost session ${sessionId} has no owning machine`);
        }
        if (protectedContent) {
          requireEncryptedRoostStreamsOwner({
            protocolCapabilities: await getMachineProtocolCapabilities(machineId),
          });
        }
        const machineRoomId = getMachineRoomId(machineId);
        let ownerMachineMeta: MachineMeta | undefined;
        const readerWakes = new Set<() => void>();
        const wakeReader = () => {
          for (const wake of readerWakes) wake();
        };
        const machineObservation = repo.observeDocs(
          (event) => {
            if (event.kind === 'doc-metadata') {
              ownerMachineMeta = { ...ownerMachineMeta, ...event.patch } as MachineMeta;
              wakeReader();
            }
            if (event.kind === 'doc-existence-changed' && event.to === 'missing') {
              ownerMachineMeta = undefined;
              wakeReader();
            }
          },
          {
            query: { prefix: machineRoomId },
            filter: {
              docIds: [machineRoomId],
              kinds: ['doc-metadata', 'doc-existence-changed'],
              metadataFields: ['protocolCapabilities'],
            },
          }
        );
        const sessionObservation = repo.observeDocs(
          () => {
            wakeReader();
          },
          {
            query: { prefix: roomId },
            filter: {
              docIds: [roomId],
              kinds: ['doc-metadata', 'doc-existence-changed'],
            },
          }
        );
        ownerMachineMeta = machineObservation.snapshot.find(
          (entry) => entry.docId === machineRoomId
        )?.meta as MachineMeta | undefined;
        sessionReaderWakeListeners.add(wakeReader);
        document.addEventListener('visibilitychange', wakeReader);
        window.addEventListener('online', wakeReader);
        window.addEventListener('offline', wakeReader);
        disposeReaderObservation = () => {
          machineObservation.unsubscribe();
          sessionObservation.unsubscribe();
          sessionReaderWakeListeners.delete(wakeReader);
          document.removeEventListener('visibilitychange', wakeReader);
          window.removeEventListener('online', wakeReader);
          window.removeEventListener('offline', wakeReader);
          readerWakes.clear();
        };
        const sharedBridgeOptions = {
          coherentInspection: () => machineSupportsSessionHistoryInspection(ownerMachineMeta),
          cursorPaging: () => machineSupportsSessionHistoryProtocol(ownerMachineMeta),
          incremental: () => machineSupportsSessionHistoryIncremental(ownerMachineMeta),
          patches: () => machineSupportsSessionHistoryPatches(ownerMachineMeta),
          active: () =>
            document.visibilityState !== 'hidden' &&
            (targetRouter.getPlaneForMachine(machineId) === 'local' || isBrowserOnline()),
          subscribeWake: (wake: () => void) => {
            readerWakes.add(wake);
            return () => {
              readerWakes.delete(wake);
            };
          },
          accountId: deps.accountId,
          workspaceId,
          machineId,
        };
        rendererSessionDataFactory = createRoostSessionDataFactoryForMachine({
          ...sharedBridgeOptions,
          ...(protectedContent
            ? { cacheNamespace: encryptedLocalInstance(deps.e2eeLocalIdentity!) }
            : {}),
          ...(cloudPlaneEnabled && Boolean(deps.accountId?.trim())
            ? {
                onHistorySync: (next: RoostHistorySyncState) => {
                  historySync = next;
                  for (const listener of historySyncListeners) listener();
                },
                cloudHistory: (targetSessionId: SessionId) => {
                  const roostE2ee = protectedContent
                    ? (() => {
                        const resolveRoost = deps.e2ee?.resolveRoost;
                        if (!resolveRoost) throw new Error('e2ee_content_unavailable');
                        return {
                          provider: resolveRoost(targetSessionId),
                          canReadRetainedPrivateHistory: deps.e2ee?.canReadRetainedPrivateHistory,
                          readPolicy: 'encrypted-only' as const,
                          writePolicy: 'encrypt' as const,
                        };
                      })()
                    : undefined;
                  const replica = createRoostHistoryReplica({
                    accountId: deps.accountId,
                    workspaceId,
                    sessionId: targetSessionId,
                    ...(protectedContent
                      ? {
                          dbName: encryptedRoostReplicaDbName(
                            encryptedLocalInstance(deps.e2eeLocalIdentity!)
                          ),
                          resolveBucketId: () => deps.e2ee?.bucketId(),
                          e2ee: roostE2ee,
                          canWrite: () => deps.e2ee?.codeCollabRole?.get() === 'write',
                        }
                      : {}),
                    webSocketEnabled: streamsWebSocketEnabled,
                    wsAuthPoolKey,
                    ...(streamsWebSocketEnabled
                      ? { webSocketAuth: workspaceStreamsWebSocketAuth }
                      : {}),
                    isSyncAllowed: () =>
                      !disposePromise && (Boolean(authToken) || !authTokenResolved),
                    resolveStreamsTransport: (accessOptions) =>
                      getWorkspaceStreamsGrant({
                        forceRefresh: accessOptions?.forceRefresh,
                        ...(accessOptions?.previousToken !== undefined
                          ? { previousToken: accessOptions.previousToken }
                          : {}),
                        signal: accessOptions?.signal
                          ? AbortSignal.any([accessOptions.signal, sessionReaderAbort.signal])
                          : sessionReaderAbort.signal,
                      }),
                  });
                  activeRoostReplicas.add(replica);
                  const closeTracked = (): Promise<void> => {
                    activeRoostReplicas.delete(replica);
                    const closing = replica.close().finally(() => {
                      closingRoostReplicas.delete(closing);
                    });
                    closingRoostReplicas.add(closing);
                    return closing;
                  };
                  return {
                    ...replica,
                    close: closeTracked,
                    dispose: () => {
                      void closeTracked();
                    },
                  };
                },
              }
            : {}),
          live: () => machineSupportsSessionHistorySubscription(ownerMachineMeta),
          resolvePlane: async (targetMachineId) => {
            await waitForContentAdmission();
            const plane = await targetRouter.resolvePlaneForMachine(targetMachineId, {
              timeoutMs: LOCAL_MACHINE_ID_READY_TIMEOUT_MS,
            });
            if (plane === 'local' && !getIpcServices()) {
              throw new Error(
                `Roost session ${sessionId} is local, but the Electron session-control bridge is unavailable`
              );
            }
            return plane;
          },
        });
      }
      conversation = createConversationSession(sessionDoc, {
        sessionId,
        backendKind,
        ...(rendererSessionDataFactory ? { createSessionData: rendererSessionDataFactory } : {}),
      });
    } catch (error) {
      disposeReaderObservation();
      // A Roost session without its renderer adapter fails closed. Release the
      // cold repo handle before the cache gets a chance to retry the open.
      await repo.unloadDoc(roomId).catch(() => {});
      throw error;
    }
    const { mirror, history, sessionData, dispose: disposeConversation } = conversation;

    // Inbound progress for stall diagnostics: the room can stay joined while
    // nothing it receives is applied. One timestamp per import, no payload.
    const storeOpenedAt = Date.now();
    let lastRemoteImportAt: number | null = null;
    const unsubscribeImportWatch = persistedDoc.doc.subscribe((event) => {
      if (event.by === 'import') lastRemoteImportAt = Date.now();
    });

    type SyncJoinAttempt = {
      readonly controller: AbortController;
      readonly promise: Promise<void>;
    };
    const syncTracker = createTrackedRoomSyncTracker(roomId);
    // Track subscription for cleanup
    let roomSub: Awaited<ReturnType<typeof persistedDoc.joinRoom>> | null = null;
    let attachedReadinessPlane: WorkspaceTargetPlane | null = null;
    let cloudRepairUnsubscribe: (() => void) | null = null;
    let disposed = false;
    let syncLeaseCount = 0;
    let syncReleaseTimer: ReturnType<typeof setTimeout> | null = null;
    let joinAttempt: SyncJoinAttempt | null = null;
    // A join whose every attempt failed leaves no room for repo.reconnect() to
    // repair, so the store re-joins on its own backoff while a lease remains.
    let joinRetryTimer: ReturnType<typeof setTimeout> | null = null;
    let joinRetryAttempt = 0;
    let resolveFirstSynced: (() => void) | null = null;
    const firstSynced = new Promise<void>((resolve) => {
      resolveFirstSynced = resolve;
    });

    const attachReadinessBinding = (sub: RepoRoomSubscription) => {
      const nextPlane = targetRouter.getReadinessTransportForRoom({ kind: 'doc', id: roomId });
      if (attachedReadinessPlane === nextPlane) {
        return;
      }
      attachedReadinessPlane = nextPlane;
      const nextBinding = sub.subscription(nextPlane);
      syncTracker.attach(nextBinding);
      void nextBinding.firstSyncedWithRemote
        .then(() => {
          if (disposed || roomSub !== sub || attachedReadinessPlane !== nextPlane) {
            return;
          }
          syncTracker.markFirstSynced();
          resolveFirstSynced?.();
          resolveFirstSynced = null;
        })
        .catch(() => {
          // Subscription status transitions drive error/reconnecting states.
        });
    };

    const rebindReadinessBinding = () => {
      if (disposed || !roomSub) {
        return;
      }
      attachReadinessBinding(roomSub);
    };
    docRoomReadinessRebinders.add(rebindReadinessBinding);

    const clearSyncReleaseTimer = () => {
      if (syncReleaseTimer !== null) {
        clearTimeout(syncReleaseTimer);
        syncReleaseTimer = null;
      }
    };

    const clearJoinRetryTimer = () => {
      if (joinRetryTimer !== null) {
        clearTimeout(joinRetryTimer);
        joinRetryTimer = null;
      }
    };

    const stopSyncNow = () => {
      clearSyncReleaseTimer();
      clearJoinRetryTimer();
      joinRetryAttempt = 0;
      cloudRepairUnsubscribe?.();
      cloudRepairUnsubscribe = null;
      const activeAttempt = joinAttempt;
      joinAttempt = null;
      activeAttempt?.controller.abort();
      if (roomSub) {
        const sub = roomSub;
        roomSub = null;
        attachedReadinessPlane = null;
        sub.unsubscribe();
      } else {
        attachedReadinessPlane = null;
      }
      // unsubscribe() does not emit a status change, and aborting an in-flight
      // join may happen before or after attach(). Reset to idle so the room-sync
      // registry no longer treats this cached UI room as joined or connecting,
      // which would suppress future eager sync.
      syncTracker.markStopped();
    };

    const startSync = () => {
      clearSyncReleaseTimer();
      if (disposed || roomSub || joinAttempt) {
        return;
      }
      // A new lease or sync wait is a caller asking now: it pre-empts the
      // pending backoff (keeping its attempt count) instead of waiting it out.
      clearJoinRetryTimer();

      // Join while a sync cycle is active. Brief tab switches (<2s) keep the
      // attempt alive until stopSyncNow() aborts its controller; completing inside
      // that debounce window preserves the live roomSub so a fast switch-back
      // stays synced instead of wedging on an unsubscribed handle.
      const controller = new AbortController();
      let currentAttempt: SyncJoinAttempt | null = null;
      const isStaleAttempt = () =>
        disposed || controller.signal.aborted || joinAttempt !== currentAttempt;
      const promise = waitForPromiseOrAbort(transportReady.promise, controller.signal).then(
        async () => {
          if (isStaleAttempt()) {
            return;
          }
          try {
            // Best-effort ownership resolution: an unknown room mounts pure cloud
            // and gains its local member when meta resolves (refreshRoutes).
            await targetRouter.prepareSessionTarget(sessionId).catch(() => undefined);
            if (isStaleAttempt()) {
              return;
            }
            const joined = await waitForRoomToSync(() => persistedDoc.joinRoom(), {
              roomId,
              // Give the caller one task to populate the new doc before bootstrapping
              // the remote room. This avoids racing brand-new session creation.
              initialDelayMs: 0,
              signal: controller.signal,
              isCancelled: isStaleAttempt,
              firstSynced: (sub) => readinessBindingForDocRoom(sub, roomId).firstSyncedWithRemote,
              onSubscription: (joinedSub) => {
                if (isStaleAttempt()) {
                  joinedSub.unsubscribe();
                  return;
                }
                roomSub = joinedSub;
                attachedReadinessPlane = null;
                attachReadinessBinding(joinedSub);
                cloudRepairUnsubscribe?.();
                cloudRepairUnsubscribe = watchCloudBindingForRepair(joinedSub);
              },
            });
            if (!joined || isStaleAttempt()) {
              joined?.unsubscribe();
              if (joined && roomSub === joined) {
                roomSub = null;
              }
              return;
            }
            roomSub = joined;
            joinRetryAttempt = 0;
            syncTracker.markFirstSynced();
            resolveFirstSynced?.();
            resolveFirstSynced = null;
          } catch (error) {
            if (isStaleAttempt()) {
              return;
            }
            syncTracker.markFirstSyncFailed();
            // A returned subscription keeps self-healing inside the SDK; only a
            // join that never produced one needs a fresh attempt.
            if (!roomSub && syncLeaseCount > 0) {
              const delayMs = computeLocalReconnectDelayMs(joinRetryAttempt);
              joinRetryAttempt += 1;
              console.warn('createWorkspaceRuntime: session room join failed; retrying', {
                workspaceId,
                roomId,
                attempt: joinRetryAttempt,
                delayMs,
              });
              joinRetryTimer = setTimeout(() => {
                joinRetryTimer = null;
                // A pending release owns the room once the last lease is gone.
                if (syncLeaseCount > 0) startSync();
              }, delayMs);
            }
            throw error;
          }
        }
      );
      currentAttempt = { controller, promise };
      joinAttempt = currentAttempt;
      void promise
        .catch(() => {})
        .finally(() => {
          if (joinAttempt === currentAttempt) {
            joinAttempt = null;
          }
          if (!disposed && syncLeaseCount <= 0 && syncReleaseTimer === null && roomSub) {
            syncReleaseTimer = setTimeout(stopSyncNow, SESSION_ROOM_SYNC_RELEASE_DELAY_MS);
          }
        });
    };

    const acquireSync = () => {
      if (disposed) {
        return () => {};
      }
      syncLeaseCount += 1;
      startSync();
      let released = false;
      return () => {
        if (released) {
          return;
        }
        released = true;
        syncLeaseCount = Math.max(0, syncLeaseCount - 1);
        if (syncLeaseCount > 0 || disposed) {
          return;
        }
        clearSyncReleaseTimer();
        syncReleaseTimer = setTimeout(stopSyncNow, SESSION_ROOM_SYNC_RELEASE_DELAY_MS);
      };
    };

    sharedWindowDocuments.set(roomId, sessionDoc);
    const retryStoreSync = async (): Promise<void> => {
      if (disposed || disposePromise) {
        return;
      }
      if (roomSub) {
        const binding = readinessBindingForDocRoom(roomSub, roomId);
        if (binding.status !== 'detached') {
          await rejoinTrackedRoomBinding(binding, `room=doc:${roomId}`);
        }
        return;
      }
      if (syncLeaseCount > 0) {
        startSync();
      }
    };
    sessionStoreSyncRetriers.set(sessionId, retryStoreSync);
    void firstSynced.catch(() => {});

    return {
      sessionId,
      roomId,
      historyBackend: resolveSessionHistoryBackendKind(sessionMeta),
      doc: persistedDoc.doc as LoroDoc,
      firstSynced,
      acquireSync,
      getSyncState: () =>
        syncLeaseCount > 0 || roomSub || joinAttempt ? syncTracker.getSyncState() : 'idle',
      subscribeSyncState: (listener) =>
        syncTracker.subscribeSyncState((state) => {
          listener(syncLeaseCount > 0 || roomSub || joinAttempt ? state : 'idle');
        }),
      getState: () => mirror.getState() as SessionDocState,
      getHistorySync: () => historySync,
      subscribeHistorySync: (listener) => {
        historySyncListeners.add(listener);
        return () => historySyncListeners.delete(listener);
      },
      setState: (updater) => {
        mirror.setState(updater as never);
      },
      subscribe: (listener) => mirror.subscribe(listener as never),
      history,
      sessionData,
      dispose: () => {
        disposed = true;
        if (sessionStoreSyncRetriers.get(sessionId) === retryStoreSync) {
          sessionStoreSyncRetriers.delete(sessionId);
        }
        docRoomReadinessRebinders.delete(rebindReadinessBinding);
        sharedWindowDocuments.delete(roomId);
        materializedSessionIds.delete(sessionId);
        stopSyncNow();
        syncTracker.dispose();
        unsubscribeImportWatch();
        disposeConversation();
        disposeReaderObservation();
        historySyncListeners.clear();
      },
      inspectSync: async ({ uploadProbeTimeoutMs }) => {
        const binding = roomSub ? readinessBindingForDocRoom(roomSub, roomId) : null;
        const bindingStatus = binding?.status ?? null;
        // Waits only for this replica's pending uploads to drain. It settles
        // at once when nothing is pending, so it says nothing about inbound
        // applies; a timeout means local changes stayed unsent.
        const probe = binding
          ? await binding.waitFor({
              phase: 'pending-upload-empty',
              timeoutMs: uploadProbeTimeoutMs,
            })
          : null;
        return {
          transportId:
            binding?.transportId ??
            targetRouter.getReadinessTransportForRoom({ kind: 'doc', id: roomId }),
          bindingStatus,
          syncState: syncTracker.getSyncState(),
          openedAt: storeOpenedAt,
          lastRemoteImportAt,
          pendingUploadProbe: probe?.status ?? null,
          leaseCount: syncLeaseCount,
          joinInFlight: joinAttempt !== null,
          roomSubPresent: roomSub !== null,
        };
      },
      waitUntilSynced: async (signal?: AbortSignal) => {
        if (signal) await waitForPromiseOrAbort(transportReady.promise, signal);
        else await transportReady.promise;
        if (signal?.aborted) {
          return;
        }
        const releaseSync = acquireSync();
        try {
          // Resolves when the caller aborts so we can stop awaiting the room join
          // and release our sync lease promptly. Without this, an aborted prefetch
          // would keep the lease (and the SSE join) alive until the room naturally
          // settled, defeating the offline/hidden/timeout pause.
          const aborted = signal
            ? new Promise<void>((resolve) => {
                signal.addEventListener('abort', () => resolve(), { once: true });
              })
            : null;
          if (joinAttempt) {
            const join = joinAttempt.promise.catch(() => {});
            await (aborted ? Promise.race([join, aborted]) : join);
          }
          if (signal?.aborted) {
            return;
          }
          const synced = roomSub ? waitUntilRoomSynced(roomSub, roomId) : undefined;
          if (synced) {
            await (aborted ? Promise.race([synced, aborted]) : synced);
          }
        } finally {
          releaseSync();
        }
      },
    };
  };

  const sessionStoreCache = createManagedStoreCache<SessionId, SessionDocStore>({
    create: async (sessionId) => {
      materializedSessionIds.add(sessionId);
      eagerSyncWorkerClient?.cancel(getSessionRoomId(sessionId));
      try {
        return await createSessionStore(sessionId);
      } catch (error) {
        materializedSessionIds.delete(sessionId);
        throw error;
      }
    },
    releaseDelayMs: STORE_RELEASE_DELAY_MS,
    ...(nativeMeta ? { idleCap: 24 } : {}),
    // The cache is the doc's sole application-layer owner: hard release = stop
    // sync + Mirror.dispose (store.dispose) + repo.unloadDoc, serialized per key
    // by the cache so a concurrent acquire waits for the unload, then recreates.
    unload: (sessionId) => repo.unloadDoc(getSessionRoomId(sessionId)),
  });

  const createPreviewVisualCommentStore = async (
    sessionId: SessionId
  ): Promise<PreviewVisualCommentDocStore> => {
    const roomId = getPreviewCommentRoomId(sessionId);
    const persistedDoc = await repo.openPersistedDoc(roomId);

    const mirror = new Mirror({
      doc: persistedDoc.doc as LoroDoc,
      schema: previewVisualCommentDocSchema,
      // Tolerate root keys written by peers running a newer schema version.
      ignoreUnknownProperties: true,
      initialState: { meta: { sessionId }, turns: {} },
      debug: false,
    });

    const syncTracker = createTrackedRoomSyncTracker(roomId);
    let roomSub: Awaited<ReturnType<typeof persistedDoc.joinRoom>> | null = null;
    let attachedReadinessPlane: WorkspaceTargetPlane | null = null;
    let cloudRepairUnsubscribe: (() => void) | null = null;
    let disposed = false;
    const syncAbort = new AbortController();

    const attachReadinessBinding = (sub: RepoRoomSubscription) => {
      const nextPlane = targetRouter.getReadinessTransportForRoom({ kind: 'doc', id: roomId });
      if (attachedReadinessPlane === nextPlane) {
        return;
      }
      attachedReadinessPlane = nextPlane;
      const nextBinding = sub.subscription(nextPlane);
      syncTracker.attach(nextBinding);
      void nextBinding.firstSyncedWithRemote
        .then(() => {
          if (disposed || roomSub !== sub || attachedReadinessPlane !== nextPlane) {
            return;
          }
          syncTracker.markFirstSynced();
        })
        .catch(() => {
          // Subscription status transitions drive error/reconnecting states.
        });
    };

    const rebindReadinessBinding = () => {
      if (disposed || !roomSub) {
        return;
      }
      attachReadinessBinding(roomSub);
    };
    docRoomReadinessRebinders.add(rebindReadinessBinding);

    const firstSynced = waitForPromiseOrAbort(transportReady.promise, syncAbort.signal).then(
      async () => {
        if (disposed) {
          return;
        }
        try {
          await targetRouter.prepareSessionTarget(sessionId).catch(() => undefined);
          if (disposed) {
            return;
          }
          const joined = await waitForRoomToSync(() => persistedDoc.joinRoom(), {
            roomId,
            initialDelayMs: 0,
            signal: syncAbort.signal,
            isCancelled: () => disposed,
            firstSynced: (sub) => readinessBindingForDocRoom(sub, roomId).firstSyncedWithRemote,
            onSubscription: (joinedSub) => {
              if (disposed) {
                joinedSub.unsubscribe();
                return;
              }
              roomSub = joinedSub;
              attachedReadinessPlane = null;
              attachReadinessBinding(joinedSub);
              cloudRepairUnsubscribe?.();
              cloudRepairUnsubscribe = watchCloudBindingForRepair(joinedSub);
            },
          });
          if (!joined) {
            return;
          }
          if (disposed) {
            joined.unsubscribe();
            return;
          }
          roomSub = joined;
          syncTracker.markFirstSynced();
        } catch (error) {
          if (disposed) {
            return;
          }
          syncTracker.markFirstSyncFailed();
          throw error;
        }
      }
    );
    void firstSynced.catch(() => {});

    return {
      sessionId,
      roomId,
      doc: persistedDoc.doc as LoroDoc,
      firstSynced,
      getSyncState: syncTracker.getSyncState,
      subscribeSyncState: syncTracker.subscribeSyncState,
      getState: () => mirror.getState(),
      setState: (updater) => {
        mirror.setState(updater as never);
      },
      subscribe: (listener) => mirror.subscribe(listener),
      dispose: () => {
        disposed = true;
        docRoomReadinessRebinders.delete(rebindReadinessBinding);
        attachedReadinessPlane = null;
        syncAbort.abort();
        cloudRepairUnsubscribe?.();
        cloudRepairUnsubscribe = null;
        syncTracker.dispose();
        mirror.dispose();
        roomSub?.unsubscribe();
      },
      waitUntilSynced: async () => {
        await transportReady.promise;
        await firstSynced.catch(() => {});
        if (roomSub) {
          await waitUntilRoomSynced(roomSub, roomId);
        }
      },
    };
  };

  const previewVisualCommentStoreCache = createManagedStoreCache<
    SessionId,
    PreviewVisualCommentDocStore
  >({
    create: createPreviewVisualCommentStore,
    releaseDelayMs: STORE_RELEASE_DELAY_MS,
    // Same ownership contract as sessionStoreCache: the cache alone unloads the
    // doc from the repo on hard release, serialized per key.
    unload: (sessionId) => repo.unloadDoc(getPreviewCommentRoomId(sessionId)),
  });

  const scheduleStoreCache = createManagedStoreCache<string, ScheduleDocStore>({
    releaseDelayMs: STORE_RELEASE_DELAY_MS,
    unload: (id) => repo.unloadDoc(getScheduleRoomId(id)),
    create: async (id) => {
      const roomId = getScheduleRoomId(id);
      const handle = await repo.openPersistedDoc(roomId);
      const mirror = new Mirror({
        doc: handle.doc as LoroDoc,
        schema: scheduleDocSchema,
        ignoreUnknownProperties: true,
      });
      let room: RepoRoomSubscription | null = null;
      let disposed = false;
      const syncAbort = new AbortController();
      const firstSynced = waitForPromiseOrAbort(transportReady.promise, syncAbort.signal).then(
        async () => {
          if (disposed) {
            return;
          }
          const joined = await waitForRoomToSync(() => handle.joinRoom(), {
            roomId,
            initialDelayMs: 0,
            signal: syncAbort.signal,
            isCancelled: () => disposed,
            firstSynced: (sub) => readinessBindingForDocRoom(sub, roomId).firstSyncedWithRemote,
            onSubscription: (sub) => {
              if (disposed) {
                sub.unsubscribe();
                return;
              }
              room = sub;
            },
          });
          if (disposed) joined?.unsubscribe();
          else room = joined ?? null;
        }
      );
      void firstSynced.catch(() => {});
      return {
        roomId,
        firstSynced,
        getState: () => scheduleDocumentFromMirrorState(mirror.getState(), id),
        subscribe: (listener) => mirror.subscribe(listener),
        waitUntilSynced: async () => {
          await firstSynced.catch(() => {});
          if (room && !disposed)
            await waitForScheduleWriteSync(
              readinessBindingForDocRoom(room, roomId),
              syncAbort.signal
            );
        },
        dispose: () => {
          disposed = true;
          syncAbort.abort();
          mirror.dispose();
          room?.unsubscribe();
        },
      };
    },
  });

  // Today pages (specs/today-outline.md): opened locally, joined only once
  // registered, so viewing a day never creates a server stream.
  /**
   * Resolves once `binding` has restored from the remote, waiting again on
   * each status change after a wait that ended without it (the room healing
   * inside the SDK). Never settles once `signal` aborts.
   */
  const waitUntilRoomRestored = (
    binding: ReturnType<typeof readinessBindingForDocRoom>,
    signal: AbortSignal
  ): Promise<void> =>
    new Promise((resolve) => {
      let stopWatching: (() => void) | undefined;
      const attempt = () => {
        stopWatching?.();
        stopWatching = undefined;
        if (signal.aborted) return;
        void binding.waitFor({ phase: 'restored', signal }).then(
          (result) => {
            if (result.status === 'complete') resolve();
            else if (!signal.aborted) stopWatching = binding.onStatusChange(attempt);
          },
          () => {
            if (!signal.aborted) stopWatching = binding.onStatusChange(attempt);
          }
        );
      };
      signal.addEventListener('abort', () => stopWatching?.(), { once: true });
      attempt();
    });

  const todayPageStoreCache = createTodayPageStoreCache({
    releaseDelayMs: STORE_RELEASE_DELAY_MS,
    idleCap: TODAY_IDLE_PAGE_CAP,
    retryDelayMs: todayPageRetryDelayMs,
    setTimer: (callback, ms) => {
      const timer = setTimeout(callback, ms);
      return () => clearTimeout(timer);
    },
    onBackgroundError: (docId, stage, error) => {
      console.warn('Today page background step failed', { docId, stage, error });
    },
    repo: {
      openDoc: async (docId) => {
        const handle = await repo.openPersistedDoc(docId);
        return {
          doc: handle.doc as LoroDoc,
          joinRoom: async (signal) => {
            // Same release contract as schedule stores: a released page stops waiting
            // and never keeps a room it no longer owns.
            await waitForPromiseOrAbort(transportReady.promise, signal);
            // Assigned in a callback: widen it so control flow keeps the type.
            let joined = null as RepoRoomSubscription | null;
            let subscription: RepoRoomSubscription | null;
            try {
              subscription = await waitForRoomToSync(() => handle.joinRoom(), {
                roomId: docId,
                initialDelayMs: 0,
                signal,
                isCancelled: () => signal.aborted,
                firstSynced: (sub) => readinessBindingForDocRoom(sub, docId).firstSyncedWithRemote,
                onSubscription: (sub) => {
                  if (signal.aborted) sub.unsubscribe();
                  else joined = sub;
                },
              });
            } catch (error) {
              // As for session rooms: a subscription that exists heals inside the
              // SDK, so the page keeps it; only a join that produced none fails.
              if (signal.aborted) {
                joined?.unsubscribe();
                return null;
              }
              if (!joined) throw error;
              return {
                room: joined,
                synced: waitUntilRoomRestored(readinessBindingForDocRoom(joined, docId), signal),
              };
            }
            if (signal.aborted) {
              (subscription ?? joined)?.unsubscribe();
              return null;
            }
            return subscription ? { room: subscription, synced: Promise.resolve() } : null;
          },
        };
      },
      isRegistered: async (docId) => {
        const entry = await repo.getDocMeta(docId);
        return Boolean(entry && !isLoroRepoDocDeleted(entry));
      },
      upsertDocMeta: (docId, meta) => repo.upsertDocMeta(docId, meta),
      unloadDoc: (docId) => repo.unloadDoc(docId),
      observeDocs: (onEvent, query) => {
        const observation = repo.observeDocs(
          (event) => {
            // A deleted page leaves the date index; metadata alone never resurrects it.
            if (event.kind === 'doc-existence-changed') {
              onEvent({ docId: event.docId, exists: event.to === 'active' });
            } else if (event.kind === 'doc-metadata') {
              onEvent({ docId: event.docId, exists: true });
            }
          },
          {
            query,
            filter: { kinds: ['doc-existence-changed', 'doc-metadata'] },
          }
        );
        return {
          docIds: observation.snapshot
            .filter((entry) => !isLoroRepoDocDeleted(entry))
            .map((entry) => entry.docId),
          unsubscribe: observation.unsubscribe,
        };
      },
    },
  });

  // Dual-author: every client direct-authors its own durable writes and uploads
  // them over its own cloud connection; local targets additionally converge with
  // the CLI over the local plane (specs/local-first-two-plane.md 作者规则).
  const workspaceWriter = createDirectWorkspaceWriter({
    repo,
    protectedContent,
    ...(protectedContent && deps.e2ee?.signPermissionResponse
      ? { signPermissionResponse: deps.e2ee.signPermissionResponse }
      : {}),
    acquireSessionStore: sessionStoreCache.acquire,
    releaseSessionStoreRef: sessionStoreCache.releaseRef,
    acquirePreviewVisualCommentStore: previewVisualCommentStoreCache.acquire,
    releasePreviewVisualCommentStoreRef: previewVisualCommentStoreCache.releaseRef,
  });

  if (protectedContent && !isElectronRenderer()) {
    workspaceWriter.withdrawSessionMessage = async (machineId, sessionId, queueItemId) => {
      const store = await sessionStoreCache.acquire(sessionId);
      try {
        await withdrawRemoteQueueItem({
          workspaceId,
          machineId,
          sessionId,
          queueItemId,
          store,
          userId: deps.accountId,
          getMachineProtocolCapabilities,
          requestEncryptedFeature: requestEncryptedFeatureViaRuntime,
          writer: workspaceWriter,
        });
      } finally {
        sessionStoreCache.releaseRef(sessionId);
      }
    };
  }

  releaseIdleDocumentStoresBeforeReconnect = async () => {
    // Keep the warm-cache delay during normal navigation, but trim idle joined
    // rooms before reconnect. Rejected: letting repo.reconnect() revive every
    // recently viewed room, which creates a remote sync burst on mobile wake.
    await Promise.all([
      sessionStoreCache.releaseIdle(),
      previewVisualCommentStoreCache.releaseIdle(),
      scheduleStoreCache.releaseIdle(),
      todayPageStoreCache.releaseIdle(),
    ]);
  };

  // These adapters wire the pure BackgroundSyncCoordinator to runtime internals:
  // session metadata (activity), the isolated worker (one-shot prefetch),
  // and browser online/visibility (env). The coordinator itself imports none of
  // these — see background-sync-coordinator.ts.
  const sessionIdFromRoomId = (roomId: string): SessionId =>
    roomId.slice(SESSION_DOC_PREFIX.length) as SessionId;

  const toSessionActivitySnapshot = (
    sessionId: SessionId,
    meta: Record<string, unknown>
  ): SessionActivitySnapshot => {
    const status =
      meta.status &&
      typeof meta.status === 'object' &&
      typeof (meta.status as { type?: unknown }).type === 'string'
        ? (meta.status as SessionStatus)
        : undefined;
    return {
      sessionId,
      lastMessageAt: typeof meta.lastMessageAt === 'number' ? meta.lastMessageAt : undefined,
      lastReadAt: typeof meta.lastReadAt === 'number' ? meta.lastReadAt : undefined,
      status,
      isArchived: meta.isArchived === true,
      isPinned: meta.isPinned === true,
      parentSessionId:
        typeof meta.parentSessionId === 'string' ? (meta.parentSessionId as SessionId) : undefined,
    };
  };

  const sessionIdSetsEqual = (
    left: ReadonlySet<SessionId> | null,
    right: ReadonlySet<SessionId> | null
  ): boolean => {
    if (left === right) {
      return true;
    }
    if (!left || !right) {
      return false;
    }
    if (left.size !== right.size) {
      return false;
    }
    for (const id of left) {
      if (!right.has(id)) {
        return false;
      }
    }
    return true;
  };

  const backgroundSyncSnapshots = new Map<SessionId, SessionActivitySnapshot>();
  let backgroundSyncActivityListener: ((snap: SessionActivitySnapshot) => void) | null = null;
  const backgroundSyncEnvListeners = new Set<() => void>();
  const backgroundSyncVisibilityListeners = new Set<() => void>();
  const eagerSyncVisibleSessionIdsBySource = new Map<string, Set<SessionId>>();
  let eagerSyncVisibleSessionIds: Set<SessionId> | null = null;
  const notifyBackgroundSyncEnvChange = () => {
    for (const listener of Array.from(backgroundSyncEnvListeners)) {
      listener();
    }
  };
  const notifyBackgroundSyncVisibilityChange = () => {
    for (const listener of Array.from(backgroundSyncVisibilityListeners)) {
      listener();
    }
  };
  const setEagerSyncVisibleSessionIds = (
    sourceId: string,
    sessionIds: readonly SessionId[] | null
  ) => {
    const normalizedSourceId = sourceId.trim();
    if (!normalizedSourceId) {
      return;
    }
    const previous = eagerSyncVisibleSessionIds;
    if (sessionIds) {
      eagerSyncVisibleSessionIdsBySource.set(normalizedSourceId, new Set(sessionIds));
    } else {
      eagerSyncVisibleSessionIdsBySource.delete(normalizedSourceId);
    }
    if (eagerSyncVisibleSessionIdsBySource.size === 0) {
      eagerSyncVisibleSessionIds = null;
    } else {
      const merged = new Set<SessionId>();
      for (const ids of eagerSyncVisibleSessionIdsBySource.values()) {
        for (const id of ids) {
          merged.add(id);
        }
      }
      eagerSyncVisibleSessionIds = merged;
    }
    if (!sessionIdSetsEqual(previous, eagerSyncVisibleSessionIds)) {
      notifyBackgroundSyncVisibilityChange();
    }
  };
  const isEagerSyncSessionVisible = (sessionId: SessionId): boolean =>
    eagerSyncVisibleSessionIds?.has(sessionId) ?? false;
  const requestSessionPrefetch = (sessionId: SessionId) => {
    if (disposePromise) return;
    backgroundSyncCoordinator?.requestPrefetch(sessionId);
  };

  const beginBackgroundSyncCoordinator = () => {
    if (backgroundSyncCoordinator || backgroundSyncCoordinatorStartPromise || disposePromise) {
      return;
    }

    let changedDuringSeed: Set<SessionId> | undefined = new Set();
    const watchHandle = repo.watch(
      (event) => {
        if (
          (event.kind !== 'doc-metadata' && event.kind !== 'doc-existence-changed') ||
          !isSessionDocRoomId(event.docId)
        ) {
          return;
        }
        const sessionId = sessionIdFromRoomId(event.docId);
        changedDuringSeed?.add(sessionId);
        void repo.getDocMeta(event.docId).then((entry) => {
          if (!entry || isLoroRepoDocDeleted(entry)) {
            backgroundSyncSnapshots.delete(sessionId);
            return;
          }
          const snapshot = toSessionActivitySnapshot(
            sessionId,
            entry.meta as Record<string, unknown>
          );
          backgroundSyncSnapshots.set(sessionId, snapshot);
          backgroundSyncActivityListener?.(snapshot);
        });
      },
      { kinds: ['doc-metadata', 'doc-existence-changed'] }
    );
    watchHandles.push(watchHandle);

    backgroundSyncCoordinatorStartPromise = (async () => {
      const highWaterStore = await createEagerSyncHighWaterStore(cacheIdentity.namespace);
      if (disposePromise) {
        highWaterStore.close();
        return;
      }
      backgroundSyncHighWaterStore = highWaterStore;

      backgroundSyncCoordinator = createBackgroundSyncCoordinator({
        activitySource: {
          list: () => Array.from(backgroundSyncSnapshots.values()),
          subscribe: (onChange) => {
            backgroundSyncActivityListener = onChange;
            return () => {
              if (backgroundSyncActivityListener === onChange) {
                backgroundSyncActivityListener = null;
              }
            };
          },
        },
        registry: roomSyncRegistry,
        prefetcher: {
          getRetryAt: (sessionId) => eagerSyncWorkerClient?.getRetryAt(getSessionRoomId(sessionId)),
          prefetch: async (sessionId, lastMessageAt, signal) => {
            if (signal.aborted || materializedSessionIds.has(sessionId)) {
              return 'skipped';
            }
            return (
              eagerSyncWorkerClient?.prefetch(getSessionRoomId(sessionId), lastMessageAt, signal) ??
              'skipped'
            );
          },
        },
        env: {
          isOnline: () => isBrowserOnline(),
          isAppVisible: () =>
            !jotaiStore.get(navigationSidebarHiddenAtom) &&
            (typeof document === 'undefined' || document.visibilityState === 'visible'),
          subscribe: (onChange) => {
            backgroundSyncEnvListeners.add(onChange);
            const unsubscribeSidebar = jotaiStore.sub(navigationSidebarHiddenAtom, onChange);
            return () => {
              unsubscribeSidebar();
              backgroundSyncEnvListeners.delete(onChange);
            };
          },
        },
        visibility: {
          isVisible: isEagerSyncSessionVisible,
          subscribe: (onChange) => {
            backgroundSyncVisibilityListeners.add(onChange);
            return () => {
              backgroundSyncVisibilityListeners.delete(onChange);
            };
          },
        },
        clock: { now: () => Date.now() },
        scheduler: {
          setTimeout: (handler, ms) => setTimeout(handler, ms),
          clearTimeout: (handle) => clearTimeout(handle as Parameters<typeof clearTimeout>[0]),
        },
        policy: resolveEagerSyncPolicy(deps.eagerSyncSurface ?? 'web'),
        highWaterStore,
      });

      const coordinator = backgroundSyncCoordinator;
      try {
        const { sessions } = await readSessionAndMachineMetas(
          repo,
          deps.readDocMetaCache,
          sessionReaderAbort.signal
        );
        if (!disposePromise && backgroundSyncCoordinator === coordinator) {
          for (const [roomId, meta] of Object.entries(sessions)) {
            const sessionId = sessionIdFromRoomId(roomId);
            if (!changedDuringSeed?.has(sessionId)) {
              backgroundSyncSnapshots.set(sessionId, toSessionActivitySnapshot(sessionId, meta));
            }
          }
        }
      } catch {
        void 0;
      }
      changedDuringSeed = undefined;
      if (disposePromise || backgroundSyncCoordinator !== coordinator) {
        highWaterStore.close();
        if (backgroundSyncHighWaterStore === highWaterStore) {
          backgroundSyncHighWaterStore = null;
        }
        return;
      }
      coordinator.start();
    })()
      .catch((error) => {
        console.warn('createWorkspaceRuntime: failed to start background eager-sync', {
          workspaceId,
          error,
        });
        backgroundSyncCoordinator?.stop();
        backgroundSyncCoordinator = null;
        backgroundSyncHighWaterStore?.close();
        backgroundSyncHighWaterStore = null;
      })
      .finally(() => {
        changedDuringSeed = undefined;
        backgroundSyncCoordinatorStartPromise = null;
      });
  };

  startBackgroundSyncCoordinator = () => {
    if (
      !prefetchesSessions ||
      deps.backgroundWork === false ||
      hasCanonicalLocalWorkspaceTransport()
    )
      return;
    if (
      backgroundSyncCoordinator ||
      backgroundSyncCoordinatorStartPromise ||
      cancelDelayedBackgroundSyncStart ||
      disposePromise
    ) {
      return;
    }

    cancelDelayedBackgroundSyncStart = scheduleAfterStartupNavigationCooldown(() => {
      cancelDelayedBackgroundSyncStart = null;
      if (disposePromise) {
        return;
      }
      console.info(
        'createWorkspaceRuntime: startup navigation cooldown elapsed; starting background eager-sync',
        {
          workspaceId,
        }
      );
      beginBackgroundSyncCoordinator();
    });
  };

  const dispose = () => {
    legacyBacklogReplay.abort(RUNTIME_ABORT_REASON);
    if (disposeAttempt) return disposeAttempt;
    // loro-repo marks itself destroyed before closing its children. A failed
    // terminal destroy has no retry/drain receipt; its later no-op is not proof.
    if (uncertainRepoClose) return disposePromise!;

    // Publish retirement before any cancellation callback or asynchronous close runs.
    const attempt = Promise.resolve().then(async () => {
      await closeStep('dispatch', async () => {
        encryptedAcpCloseCancellation = true;
        const cancellationController = new AbortController();
        try {
          const cancellations = Array.from(encryptedAcpActive, (operation) =>
            operation.cancel(cancellationController.signal)
          );
          for (const start of encryptedAcpStarts.values()) start.abort();
          cancellations.push(
            ...Array.from(encryptedAcpOperations.values(), (operation) => operation.cancel())
          );
          if (cancellations.length) {
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
              await Promise.race([
                Promise.allSettled(cancellations),
                new Promise<void>((resolve) => {
                  timer = setTimeout(resolve, 2000);
                }),
              ]);
            } finally {
              if (timer) clearTimeout(timer);
            }
          }
        } finally {
          cancellationController.abort();
          encryptedAcpCloseCancellation = false;
        }
        await encryptedDispatch?.close();
        encryptedDispatch = undefined;
      });
      await closeStep('readers', async () => {
        authTokenResolved = true;
        notifyAuthTokenWaiters();
        const replicas = [...activeRoostReplicas];
        activeRoostReplicas.clear();
        sessionReaderAbort.abort(RUNTIME_ABORT_REASON);
        windowBootstrap?.close();
        sharedWindowDocuments.clear();
        streamsTokenAbort?.abort(RUNTIME_ABORT_REASON);
        await Promise.allSettled([
          ...replicas.map((replica) => replica.close()),
          ...closingRoostReplicas,
        ]);
      });
      const reconnectsClosed = Promise.all([
        localReconnectLoop?.close(),
        cloudReconnectLoop?.close(),
        webAttachReconnectLoop?.close(),
      ]);
      // Held sends are in memory only: closing the workspace drops them.
      void reconnectsClosed.catch(() => {});
      await closeStep('pending-input', () => pendingSends.dispose());
      // Cancel and join send I/O while its cache, transport and repo still exist.
      await closeStep('send-resources', () => sendResources.dispose());
      clearSessionImageCache();
      await closeStep('listeners', () => {
        cancelDelayedBackgroundSyncStart?.();
        cancelDelayedBackgroundSyncStart = null;
        cancelDelayedStartupAcpCapabilitiesRefresh?.();
        cancelDelayedStartupAcpCapabilitiesRefresh = null;
        startupAcpCapabilitiesRefreshAbortController?.abort(RUNTIME_ABORT_REASON);
        startupAcpCapabilitiesRefreshAbortController = null;
        startupAcpWindowLockPending = false;
        for (const entry of inFlightAcpCapabilitiesRefreshes.values()) {
          entry.controller.abort();
        }
        inFlightAcpCapabilitiesRefreshes.clear();
        backgroundSyncCoordinator?.stop();
        backgroundSyncCoordinator = null;
        unsubscribeSessionStreamGcAbort?.();
        unsubscribeSessionStreamGcAbort = null;
        sessionStreamGcScheduler?.dispose();
        sessionStreamGcScheduler = null;
        cloudStreamsTransport = null;
        backgroundSyncHighWaterStore?.close();
        backgroundSyncHighWaterStore = null;
        eagerSyncWorkerClient?.dispose();
        eagerSyncWorkerClient = null;
        localReconnectLoop?.stop();
        cloudReconnectLoop?.stop();
        webAttachReconnectLoop?.stop();
        if (reconnectBackstopTimer) {
          clearInterval(reconnectBackstopTimer);
          reconnectBackstopTimer = null;
        }
        untrackPresenceSync();
        unsubscribeStartupAcpCapabilitiesPresence();
        unsubscribePresenceSyncState?.();
        unsubscribeRoostRole?.();
        unsubscribeRoostEpochReady?.();
        untrackMachineMonitorSync();
        untrackPromptSuggestionSync();
        document.removeEventListener('visibilitychange', handleVisibilityChange);
        window.removeEventListener('online', handleOnline);
        window.removeEventListener('offline', handleOffline);
        transportReady.reject(new Error('Runtime disposed'));

        for (const pending of pendingSessionCreateResponses.values()) {
          clearTimeout(pending.timeoutId);
          pending.resolve(null);
        }
        pendingSessionCreateResponses.clear();
        sessionCreateResponseCache.clear();

        for (const pending of pendingSessionCancelResponses.values()) {
          clearTimeout(pending.timeoutId);
          pending.resolve(null);
        }
        pendingSessionCancelResponses.clear();

        for (const pending of pendingSessionChatResponses.values()) {
          clearTimeout(pending.timeoutId);
          pending.resolve(null);
        }
        pendingSessionChatResponses.clear();

        for (const pending of pendingMachineStatusResponses.values()) {
          clearTimeout(pending.timeoutId);
          pending.resolve(null);
        }
        pendingMachineStatusResponses.clear();

        for (const pending of pendingMachinePingResponses.values()) {
          clearTimeout(pending.timeoutId);
          pending.resolve(null);
        }
        pendingMachinePingResponses.clear();

        machineAcpBinaryStatusRegistry.clearAll();
        machineAcpBinaryInstallRegistry.clearAll();
        for (const start of encryptedAcpStarts.values()) start.abort();
        encryptedAcpStarts.clear();
        for (const timer of encryptedAcpEarlyCancels.values()) clearTimeout(timer);
        encryptedAcpEarlyCancels.clear();
        if (encryptedAcpCancelOverflow) clearTimeout(encryptedAcpCancelOverflow);
        for (const operation of encryptedAcpOperations.values())
          void operation.cancel().catch(() => {});
        encryptedAcpOperations.clear();
        machineAcpAuthenticateRegistry.clearAll();
        machineAcpBinaryProgressListeners.clear();
        machineAcpBinaryProgressSnapshots.clear();
        machineAcpAuthenticationProgressListeners.clear();
        for (const machineId of machineProtocolCapabilitiesReads.keys()) {
          invalidateMachineProtocolCapabilities(machineId);
        }
        machineProtocolCapabilitiesCache.clear();
        machineProtocolCapabilitiesReads.clear();
        e2eeCodeCollabV3Adapter?.clear();

        for (const handle of watchHandles) {
          try {
            handle.unsubscribe();
          } catch {}
        }
        watchHandles.length = 0;
      });

      await closeStep('doc-stores', async () => {
        await sessionStoreCache.disposeAll();
        await previewVisualCommentStoreCache.disposeAll();
        await scheduleStoreCache.disposeAll();
        await todayPageStoreCache.disposeAll();
      });
      let codeCollabFileIndexCacheDisposeError: unknown = null;
      try {
        await closeStep('file-index', () => codeCollabFileIndexCache.dispose());
      } catch (error) {
        codeCollabFileIndexCacheDisposeError = error;
      }

      let teardownTransportError: unknown = null;
      try {
        await closeStep('transport', () => teardownTransport());
      } catch (error) {
        if (!isDestroyedError(error)) {
          teardownTransportError = error;
        }
      }

      // Teardown first fences/removes live bindings; SDK work can then unwind.
      // Joining includes superseded generations, not just the latest attach.
      await closeStep('io-drain', async () => {
        await Promise.allSettled([
          ...pendingWebAttaches,
          ...closingRoostReplicas,
          metaRoomJoinPromise,
          localTransportAttachPromise,
          localStartupPromise,
          initialTokenAttachPromise,
          cloudTransportDetachPromise,
        ]);
        await reconnectsClosed;
        // No reconnect sweep can add work after its loop has closed. Timed-out
        // attempts may still be running, including attempts from earlier sweeps.
        await Promise.allSettled(pendingCloudRejoins);
      });
      if (window.repo === repo) delete window.repo;

      // Keep the Repo available to the retained cleanup owner until every
      // transport/cache close succeeded. Never destroy it to mask a failure.
      if (teardownTransportError) {
        throw teardownTransportError;
      }
      if (codeCollabFileIndexCacheDisposeError) {
        throw codeCollabFileIndexCacheDisposeError;
      }
      await closeStep('repo', async () => {
        try {
          await destroyWorkspaceRepo(repo);
        } catch (error) {
          uncertainRepoClose = repo.destroyed;
          throw error;
        }
      });
    });
    // disposePromise remains a permanent admission fence between attempts.
    disposePromise = disposeAttempt = attempt;
    // Fence readers before a metadata-ready continuation can win against close.
    egressAbort.abort(RUNTIME_DISPOSED_ERROR);
    sessionReaderAbort.abort(RUNTIME_ABORT_REASON);
    void attempt.catch(() => {
      if (disposeAttempt === attempt) disposeAttempt = null;
    });
    // A rejected disposal keeps the owner live: it never reports a closed transport.
    if (transportEffects)
      void attempt.then(
        () => transportEffects.ownerClosed(true),
        () => transportEffects.ownerClosed(false)
      );

    return attempt;
  };

  // When the page becomes visible again (e.g. after mobile sleep/wake, tab switch),
  // trigger transport reconnect to recover rooms that may have entered "disconnected"
  // state due to retry exhaustion while JS was suspended.
  // The adapter-level status may still be "connected" even when individual room sessions
  // are disconnected, so we call reconnect() unconditionally. loro-repo handles rooms
  // that were previously live as well as rooms whose initial Streams join did not complete.
  const VISIBILITY_WAKE_VERIFY_LIVE_MIN_HIDDEN_MS = 30_000;
  let hiddenAtMs: number | null = document.visibilityState === 'hidden' ? Date.now() : null;
  const triggerReconnect = (
    reason: LocalReconnectTriggerReason,
    options?: { verifyLive?: boolean }
  ) => {
    if (!transportAttached && disposePromise === null && webTransportAttachPending !== null) {
      webAttachReconnectLoop?.trigger(reason, options);
      return;
    }
    if (transportAttached && !disposePromise) {
      console.info('createWorkspaceRuntime: external reconnect trigger', {
        workspaceId,
        reason,
        metaSyncState: metaSyncState(),
        initialMetaSyncCompleted,
        initialMetaSyncFailed,
      });
      if (!electronLocalDataPlane || reason === 'visibility-wake') {
        localReconnectLoop?.trigger(reason, options);
      }
      if (electronLocalDataPlane && authToken) {
        cloudReconnectLoop?.trigger(reason, options);
      }
    }
  };
  const handleVisibilityChange = () => {
    notifyBackgroundSyncEnvChange();
    if (document.visibilityState === 'hidden') {
      hiddenAtMs ??= Date.now();
      return;
    }
    if (document.visibilityState === 'visible') {
      const hiddenDurationMs = hiddenAtMs === null ? 0 : Math.max(0, Date.now() - hiddenAtMs);
      hiddenAtMs = null;
      triggerReconnect(
        'visibility-wake',
        hiddenDurationMs >= VISIBILITY_WAKE_VERIFY_LIVE_MIN_HIDDEN_MS
          ? { verifyLive: true }
          : undefined
      );
      if (hiddenDurationMs >= VISIBILITY_WAKE_VERIFY_LIVE_MIN_HIDDEN_MS) {
        machineRpcResponseDispatcher?.wake?.();
      }
      resumePendingInputs?.();
    }
  };
  // When the browser regains network connectivity, trigger reconnect immediately
  // so disconnected rooms recover without waiting for a visibility change.
  const handleOnline = () => {
    notifyBackgroundSyncEnvChange();
    triggerReconnect('network-online', { verifyLive: true });
    machineRpcResponseDispatcher?.wake?.();
    if (encryptedRpcWarmEnabled && (transportAttached || cloudTransportAttached)) {
      warmEncryptedRpc();
    }
    resumePendingInputs?.();
  };
  const handleOffline = () => {
    console.info('createWorkspaceRuntime: browser offline; stopping reconnect loop', {
      workspaceId,
      metaSyncState: metaSyncState(),
      initialMetaSyncCompleted,
      initialMetaSyncFailed,
    });
    notifyBackgroundSyncEnvChange();
    if (electronLocalDataPlane) {
      cloudReconnectLoop?.stop();
    } else {
      localReconnectLoop?.stop();
      webAttachReconnectLoop?.stop();
    }
    emitControlConnectionState();
  };
  document.addEventListener('visibilitychange', handleVisibilityChange);
  window.addEventListener('online', handleOnline);
  window.addEventListener('offline', handleOffline);
  // Level-triggered backstop: even if every event edge above is missed (a
  // status change that landed while the tab was frozen, a lost timer), the
  // reconnect loop re-evaluates registry health on a slow interval. update()
  // is a cheap no-op when nothing needs reconnecting and does NOT reset the
  // retry backoff.
  reconnectBackstopTimer = setInterval(() => {
    localReconnectLoop?.update();
    cloudReconnectLoop?.update();
    webAttachReconnectLoop?.update();
  }, RECONNECT_BACKSTOP_INTERVAL_MS);

  if (!deps.signal?.aborted) window.repo = repo;
  const codeCollabFileIndexCache = createCodeCollabFileIndexCache(
    repo,
    nativeMeta ? nativeCodeCollabFileIndexOpener(deps.workspaceId) : undefined
  );
  const convexSiteUrlForGc =
    typeof import.meta.env.VITE_CONVEX_SITE_URL === 'string'
      ? import.meta.env.VITE_CONVEX_SITE_URL.trim()
      : '';
  if (
    cloudPlaneEnabled &&
    repo.metadataMode !== 'external' &&
    (protectedContent ? Boolean(deps.e2ee?.contentStreamGcToken) : Boolean(convexSiteUrlForGc))
  ) {
    const gcMetaHooks = createRuntimeSessionStreamGcMetaHooks({
      protectedContent,
      isDisposed: () => Boolean(disposePromise),
      isCloudPlaneEnabled: () => cloudPlaneEnabled,
      isExternalMetadataMode: () => repo.metadataMode === 'external',
      isMetaRemoteCursorBypassActive,
      isTrackerSynced: () => {
        const tracker = electronLocalDataPlane ? cloudMetaTracker : metaTracker;
        return tracker?.getSyncState() === 'synced';
      },
      syncTransportMeta: async (signal) => {
        const transport = cloudStreamsTransport;
        if (!transport) return null;
        return await transport.syncMeta(repo.getMeta(), {
          signal,
          timeoutMs: 15_000,
        });
      },
      e2ee: deps.e2ee,
    });
    sessionStreamGcScheduler = createWorkspaceSessionStreamGc({
      workspaceId,
      convexSiteUrl: convexSiteUrlForGc,
      flock: repo.getMeta(),
      persistMetaNow: () => repo.persistMetaNow(),
      syncCloudMeta: gcMetaHooks.syncCloudMeta,
      isCloudMetaSynced: gcMetaHooks.isCloudMetaSynced,
      isEncryptedWorkspace: () => protectedContent,
      getWorkspaceRole: () => (protectedContent ? null : (deps.getWorkspaceRole?.() ?? null)),
      getBearerCredential: () => (protectedContent ? null : authToken),
      ...(protectedContent
        ? {
            fetchEncryptedGcToken: deps.e2ee?.contentStreamGcToken,
            getExpectedEncryptedBucketId: () => deps.e2ee?.bucketId() ?? null,
            getEncryptedRole: () => deps.e2ee?.memberRole?.get() ?? null,
            isEncryptedReady: gcMetaHooks.isEncryptedGcReady,
            canAttemptEncryptedMetaRecovery: gcMetaHooks.canAttemptEncryptedMetaRecovery,
          }
        : {}),
      hasActiveLocalSession: (sessionId) =>
        Boolean(sessionStoreCache.peek(sessionId as SessionId)) ||
        Boolean(previewVisualCommentStoreCache.peek(sessionId as SessionId)) ||
        pendingSends.hasPendingCreation(sessionId as SessionId) ||
        codeCollabFileIndexCache.has(
          getCodeCollabFileIndexFlockDocId(workspaceId, sessionId as SessionId)
        ) ||
        codeCollabFileIndexCache.has(
          getCodeCollabFileIndexSignalFlockDocId(workspaceId, sessionId as SessionId)
        ),
      envAllowlistRaw:
        typeof import.meta.env.VITE_LODY_SESSION_STREAM_GC_WORKSPACES === 'string'
          ? import.meta.env.VITE_LODY_SESSION_STREAM_GC_WORKSPACES
          : undefined,
    });
    if (protectedContent && deps.e2ee?.onAbort) {
      unsubscribeSessionStreamGcAbort = deps.e2ee.onAbort(() => {
        sessionStreamGcScheduler?.dispose();
        sessionStreamGcScheduler = null;
      });
    }
  }
  const sendResources = createSessionSendResources({
    acquire: sessionStoreCache.acquire,
    releaseRef: sessionStoreCache.releaseRef,
  });
  const isMachineRpcUnreachable = (machineId: MachineId) =>
    targetRouter.getPlaneForMachine(machineId) === 'cloud' && !isBrowserOnline();
  const pendingSends = createWorkspacePendingSends({
    onDelivered: (sessionId, turnId) =>
      jotaiStore.set(rpcDeliveredTurnsAtom, (previous) =>
        addRpcDeliveredTurn(previous, getRpcDeliveredTurnKey(sessionId, turnId))
      ),
    onDisposeHeld: preserveHeldSendTextDrafts,
    accountId: deps.accountId ?? `local:${workspaceId}`,
    workspaceId,
    ...(protectedContent ? { localIdentity: deps.e2eeLocalIdentity } : {}),
    paused: !initialMetaSyncCompleted,
    runtime: {
      repo,
      writer: workspaceWriter,
      sendResources,
      requestSessionDispatchTurn,
      requestSessionQueueOperation,
      requestSessionSteer,
      requestSessionCancel,
      contentMode: protectedContent ? 'e2ee' : 'plaintext',
      attachmentToken: protectedContent ? deps.e2ee?.attachmentToken : undefined,
      ...(prepareEncryptedDispatch ? { prepareEncryptedDispatch } : {}),
      isMachineRpcUnreachable,
      isLocalControlMachine,
    },
    token: () => authToken,
    localMachineId: () => sendLocalMachineId,
  });
  resumePendingInputs = () => {
    if (!disposePromise && initialMetaSyncCompleted)
      void pendingSends.resume().catch((error: unknown) => {
        console.warn('Pending input recovery failed', error);
      });
  };
  if (initialMetaSyncCompleted) resumePendingInputs();
  // All acquired connection resources have a close path before startup can fail.
  const abortInitialization = () => {
    void dispose().catch(() => {});
  };
  deps.signal?.addEventListener('abort', abortInitialization, { once: true });
  try {
    deps.signal?.throwIfAborted();
    if (electronLocalDataPlane) {
      localStartupPromise = ensureLocalTransport();
      if (deps.waitForContentAdmission) {
        // IndexedDB is usable before classification. This task remains owned by
        // dispose, which cancels admission before joining a late attach.
        void localStartupPromise.catch(() => {
          if (!disposePromise) deps.onControlConnectionStateChange?.('error');
        });
      } else {
        await localStartupPromise;
      }
    } else if (deps.token != null && deps.token !== '') {
      if (deps.waitForContentAdmission) {
        initialTokenAttachPromise = setAuthToken(deps.token);
        void initialTokenAttachPromise.catch(() => {
          if (!disposePromise) deps.onControlConnectionStateChange?.('error');
        });
      } else {
        await setAuthToken(deps.token);
      }
    }
    deps.signal?.throwIfAborted();
  } catch (error) {
    try {
      await dispose();
    } catch (cleanupError) {
      // eslint-disable-next-line preserve-caught-error -- Both failures are retained in AggregateError.errors.
      throw new AggregateError([error, cleanupError], 'Workspace startup and cleanup failed', {
        cause: error,
      });
    }
    throw error;
  } finally {
    deps.signal?.removeEventListener('abort', abortInitialization);
  }
  const getForkClaimRpc = async () => {
    const { createMachineForkClaimRpc } = await import('./encrypted-dispatch-legacy');
    return createMachineForkClaimRpc({
      workspaceId,
      ensureEncryptedRpc,
      ...(deps.e2ee?.signForkClaimResolution
        ? { signForkClaimResolution: deps.e2ee.signForkClaimResolution }
        : {}),
    });
  };
  const requestMachineListForkConflicts: NonNullable<
    WorkspaceRuntime['requestMachineListForkConflicts']
  > = async (targetMachineId, options) =>
    (await getForkClaimRpc()).requestMachineListForkConflicts(targetMachineId, options);
  const requestMachineResolveForkClaim: NonNullable<
    WorkspaceRuntime['requestMachineResolveForkClaim']
  > = async (input) => (await getForkClaimRpc()).requestMachineResolveForkClaim(input);
  const resolveMachinePendingForkConflicts: NonNullable<
    WorkspaceRuntime['resolveMachinePendingForkConflicts']
  > = async (targetMachineId, options) =>
    (await getForkClaimRpc()).resolveMachinePendingForkConflicts(targetMachineId, options);
  return {
    workspaceSlug: deps.workspaceSlug,
    workspaceId,
    contentMode: protectedContent ? 'e2ee' : 'plaintext',
    waitForContentAdmission,
    ...(protectedContent && deps.e2ee?.admitSend ? { admitSend: deps.e2ee.admitSend } : {}),
    protectedRpcAvailable,
    ...(protectedContent
      ? {
          protectedMemberRole: deps.e2ee?.memberRole,
          protectedCodeCollabRole: deps.e2ee?.codeCollabRole ?? {
            get: () => 'read' as const,
            subscribe: () => () => undefined,
          },
        }
      : {}),
    attachmentToken: protectedContent ? deps.e2ee?.attachmentToken : undefined,
    streamsContent: deps.content,
    ...(streamsV3 ? { streamsCodeCollabAccess: streamsV3.access } : {}),
    ...(protectedContent
      ? {
          localDataScope: { ...deps.e2eeLocalIdentity!, windowId: desktopWindowId() },
          shortcutRole: deps.e2ee?.codeCollabRole ?? {
            get: () => 'read' as const,
            subscribe: () => () => undefined,
          },
        }
      : {}),
    cloudStreamsEnabled: cloudPlaneEnabled,
    engineOwnsMachineFlocks: machineFlockRuntime.engineOwnsMachineFlocks,
    nativeEngine: nativeMeta !== null,
    streamsWebSocketEnabled,
    ...(cloudPlaneEnabled
      ? {
          getWorkspaceStreamsGrant,
          streamsWebSocketAuth: workspaceStreamsWebSocketAuth,
        }
      : {}),
    ...(prepareEncryptedDispatch ? { prepareEncryptedDispatch } : {}),
    ...(protectedContent && deps.e2ee?.signScheduleDeclaration
      ? { signScheduleDeclaration: deps.e2ee.signScheduleDeclaration }
      : {}),
    ...(protectedContent && deps.e2ee?.signPermissionResponse
      ? { signPermissionResponse: deps.e2ee.signPermissionResponse }
      : {}),
    repo,
    accountId: deps.accountId ?? null,
    pendingSends,
    isMachineRpcUnreachable,
    isLocalControlMachine,
    codeCollabFileIndexCache,
    sendResources,
    writer: workspaceWriter,
    readSessionOperationTargets: async (sessionId, operation) => {
      if (disposePromise) throw new Error('Runtime disposed');
      // This flag follows the selected meta transport: local on Desktop,
      // cloud otherwise. UI hydration and cloud availability are not this gate.
      if (!initialMetaSyncCompleted) throw new Error('Session metadata is still loading');
      const targets = await readSessionOperationTargets(repo, sessionId, operation);
      if (disposePromise) throw new Error('Runtime disposed');
      if (!initialMetaSyncCompleted) throw new Error('Session metadata is still loading');
      return targets;
    },
    openSessionArchiveTargetIndex: async (options) => {
      const assertReady = () => {
        if (disposePromise) throw new Error('Runtime disposed');
        if (!initialMetaSyncCompleted) throw new Error('Session metadata is still loading');
      };
      assertReady();
      const index = await openSessionArchiveTargetIndex(repo, options);
      try {
        assertReady();
      } catch (error) {
        index.close();
        throw error;
      }
      return {
        readTargetsForRoots: async (rootIds) => {
          assertReady();
          const result = await index.readTargetsForRoots(rootIds);
          assertReady();
          return result;
        },
        close: () => index.close(),
      };
    },
    prepareSessionTarget: (sessionId, machineId) =>
      targetRouter.prepareSessionTarget(sessionId, machineId),
    retrySessionSync: async (sessionId, machineId) => {
      if (disposePromise) return;
      await targetRouter.prepareSessionTarget(sessionId, machineId).catch(() => undefined);
      if (disposePromise) return;
      await sessionStoreSyncRetriers.get(sessionId)?.();
    },
    resolveMachineTargetPlane: (machineId, options) =>
      targetRouter.resolvePlaneForMachine(machineId, {
        timeoutMs: options?.timeoutMs ?? LOCAL_MACHINE_ID_READY_TIMEOUT_MS,
      }),
    setLocalMachineId,
    setEagerSyncVisibleSessionIds,
    requestSessionPrefetch,
    setAuthToken,
    subscribePromptSuggestion: (machineId, sessionId, listener) =>
      promptSuggestions.subscribeSession(machineId, sessionId, listener),
    subscribeMachineMonitor: (machineId, listener) =>
      targetMachineMonitor.subscribeMachine(machineId, listener),
    forceMachineMonitorSample: (machineId) => targetMachineMonitor.forceSample(machineId),
    publishSessionViewing: (args: { sessionId: SessionId; userId: string } | null) =>
      presenceTransport.publishSessionViewing(args),
    publishDesktopForeground: (userId: string | null) =>
      presenceTransport.publishDesktopForeground(userId),
    ensureDocStream,
    // Every store access must be ref-counted so eviction cannot dispose+unload
    // a doc mid-use. releaseRef only starts the warm-release timer, so this
    // wrapper is cheap for short-lived reads.
    withSessionStore: async <T>(
      sessionId: SessionId,
      fn: (store: SessionDocStore) => Promise<T> | T
    ): Promise<T> => {
      const store = await sessionStoreCache.acquire(sessionId);
      try {
        return await fn(store);
      } finally {
        sessionStoreCache.releaseRef(sessionId);
      }
    },
    releaseSessionStore: sessionStoreCache.release,
    acquireSessionStore: sessionStoreCache.acquire,
    peekSessionStore: sessionStoreCache.peek,
    releaseSessionStoreRef: sessionStoreCache.releaseRef,
    withPreviewVisualCommentStore: async <T>(
      sessionId: SessionId,
      fn: (store: PreviewVisualCommentDocStore) => Promise<T> | T
    ): Promise<T> => {
      const store = await previewVisualCommentStoreCache.acquire(sessionId);
      try {
        return await fn(store);
      } finally {
        previewVisualCommentStoreCache.releaseRef(sessionId);
      }
    },
    releasePreviewVisualCommentStore: previewVisualCommentStoreCache.release,
    acquirePreviewVisualCommentStore: previewVisualCommentStoreCache.acquire,
    releasePreviewVisualCommentStoreRef: previewVisualCommentStoreCache.releaseRef,
    withScheduleStore: async <T>(
      id: string,
      fn: (store: ScheduleDocStore) => Promise<T> | T,
      options?: { create?: boolean; deletion?: boolean }
    ): Promise<T> => {
      // A provisional ordinary Repo is for local input/read access, not for
      // accepting a scheduled body into a namespace that E2EE may retire.
      await waitForContentAdmission();
      return withScheduleWrite(
        scheduleStoreCache,
        id,
        (store) => {
          // Store acquisition or first-sync can outlive this routed runtime.
          egressAbort.signal.throwIfAborted();
          return fn(store);
        },
        options
      );
    },
    acquireScheduleStore: scheduleStoreCache.acquire,
    todayPages: todayPageStoreCache,
    releaseScheduleStoreRef: scheduleStoreCache.releaseRef,
    sendControl,
    waitForSessionCreateResponse,
    waitForSessionCancelResponse,
    waitForSessionChatResponse,
    waitForMachineStatusResponse,
    waitForMachinePingResponse,
    waitForMachineRestartResponse,
    waitForMachineUpgradeResponse,
    requestMachineAcpCapabilitiesRefresh,
    requestProviderRateLimitsRefresh,
    waitForMachineAcpAuthenticateResponse,
    subscribeMachineAcpAuthenticationProgress,
    waitForMachineAcpBinaryStatusResponse,
    waitForMachineAcpBinaryInstallResponse,
    subscribeMachineAcpBinaryProgress,
    getMachineAcpBinaryProgress,
    requestSessionAutomationControl,
    requestSessionInteractions,
    requestSessionLiveStatus,
    requestSessionCancel,
    requestSessionQueueOperation,
    requestSessionSteer,
    requestSessionGoal,
    requestSessionTerminate,
    requestSessionFork,
    requestSessionGenerateTitle,
    requestSessionEditAndResend,
    requestSessionDispatchTurn,
    requestFilePreview,
    requestFileDownloadChunk,
    requestLocalCodeCollabFileIndex,
    requestLocalCodeCollabV3Context,
    requestLocalCodeCollabV3Query,
    requestLocalCodeCollabV3Read,
    requestLocalCodeCollabV3Diff,
    requestLocalCodeCollabV3DiffRead,
    requestLocalCodeCollabV3Save,
    requestCodeCollabV3Context,
    requestCodeCollabV3Query,
    requestCodeCollabV3Read,
    requestCodeCollabV3Diff,
    requestCodeCollabV3DiffRead,
    requestCodeCollabV3Save,
    requestCodeCollabOpenText,
    requestCodeCollabRefreshText,
    requestCodeCollabSaveText,
    getDiffBlobTransportOptions,
    requestCodeCollabOpenDiffManifest,
    requestCodeCollabReadBlob,
    requestCodeCollabOpenCurrentDiff,
    requestCodeCollabOpenAllChangesDiff,
    requestCodeCollabOpenTurnDiff,
    requestCodeCollabInitDirectory,
    requestCodeCollabSearchFiles,
    requestCodeCollabListDir,
    requestCodeCollabCheckPaths,
    requestCodeCollabLspDefinition,
    requestCodeCollabLspReferences,
    requestSessionPreviewCreate,
    requestSessionPreviewEndpointAcquire,
    requestSessionPreviewEndpointRelease,
    requestSessionPreviewRevoke,
    requestSessionPreviewStatus,
    requestIosSimulatorControl,
    requestAndroidEmulatorControl,
    requestLocalProjectGitState,
    requestLocalProjectBranches,
    requestProjectProbeLocalMember,
    requestLocalProjectControl,
    requestMachineBugReport,
    requestLocalMcpTools,
    requestLocalMcpAuthentication,
    requestLocalSorbetCredentials,
    requestLocalSorbetProviders,
    requestLocalSorbetHostSettings,
    requestLocalSorbetPlugins,
    requestMemoryProvider,
    requestMemoryRepo,
    requestMachineGitHostControl,
    requestMachineBotRequests,
    requestMachineBotTriggers,
    requestMachineAgentConfig,
    requestMachinePiExtensions,
    requestMachineListForkConflicts,
    requestMachineResolveForkClaim,
    resolveMachinePendingForkConflicts,
    requestPlugin,
    dispose,
  };
}
