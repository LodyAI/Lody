import { previewVisualCommentDocSchema } from '@lody/shared/preview-comment-schema';
import { sessionDocSchema } from '@lody/shared/session-doc-schemas';
import type {
  CodeCollabV3ContextRequest,
  CodeCollabV3ContextResponse,
  CodeCollabV3DiffReadRequest,
  CodeCollabV3DiffReadResponse,
  CodeCollabV3DiffRequest,
  CodeCollabV3DiffResponse,
  CodeCollabV3QueryRequest,
  CodeCollabV3QueryResponse,
  CodeCollabV3ReadRequest,
  CodeCollabV3ReadResponse,
  CodeCollabV3SaveRequest,
  CodeCollabV3SaveResponse,
} from '@lody/shared/code-collab-v3';
import type { CodeCollabV3Plane } from '@lody/shared';
import type {
  CodeCollabOpenDiffManifestRequest,
  CodeCollabOpenDiffManifestResponse,
  CodeCollabReadBlobRequest,
  CodeCollabReadBlobResponse,
  RoostHistorySyncState,
} from '@lody/shared';
import type { FileDownloadRequest, FileDownloadResponse } from '@lody/shared';
import type {
  MachineMemoryRepoRequest,
  MachineMemoryRepoResponse,
  MemoryProviderRequest,
  MemoryProviderResponse,
  ProjectProbeLocalMemberResult,
} from '@lody/shared';
import type { PendingSessionSends } from '../lib/session-pending-sends';
import type { SessionSendResources } from '@/lib/session-send-resources';
import type { LocalFilePreviewResource } from '@lody/shared/local-file-preview';
import type { SessionData } from '@lody/shared/session-data';
import { atom } from 'jotai';
import type { LoroDoc } from 'loro-crdt';
import type { LoroRepo } from 'loro-repo';
import type { ConversationView } from '@/lib/conversation-view';
import type {
  McpToolListResult,
  WorkspaceMcpServerMeta,
  InferInputType,
  InferType,
  ClientToServer,
  LocalProjectControlRequest,
  LocalProjectControlResponse,
  SessionCreateResponse,
  SessionCancelResponse,
  SessionChatResponse,
  SessionDispatchTurnResponse,
  SessionLiveStatusResponse,
  SessionSteerResponse,
  SessionGoalAction,
  SessionGoalResponse,
  SessionDocMeta,
  SessionTurnInputConfig,
  SessionId,
  SessionMeta,
  SessionHistoryBackendKind,
  SessionArchiveTargetIndex,
  SessionOperation,
  MachineId,
  AgentConfigId,
  MachinePiExtensionsResponse,
  MachinePingResponse,
  MachineRestartResponse,
  MachineStatusResponse,
  MachineUpgradeResponse,
  MachineAcpCapabilitiesRefreshResponse,
  MachineAcpAuthenticateResponse,
  MachineAcpAuthenticationProgressMessage,
  MachineAcpBinaryStatusResponse,
  MachineAcpBinaryInstallResponse,
  MachineAcpBinaryProgressMessage,
  BugReportClientLog,
  MachineBugReportResponse,
  SessionPreviewCreateResponse,
  SessionPreviewEndpointAcquireResponse,
  SessionPreviewEndpointReleaseResponse,
  SessionPreviewRevokeResponse,
  PreviewTarget,
  PreviewTargetApproval,
  WorkspaceId,
  LocalProjectId,
  CodeCollabV2CheckPathsOk,
  CodeCollabV2CheckPathsRequest,
  CodeCollabV2Error,
  CodeCollabV2FileIndexRequest,
  CodeCollabV2FileIndexSnapshot,
  CodeCollabV2InitDirectoryOk,
  CodeCollabV2InitDirectoryRequest,
  CodeCollabV2ListDirOk,
  CodeCollabV2ListDirRequest,
  CodeCollabV2LspUnsupported,
  CodeCollabV2OpenAllChangesDiffRequest,
  CodeCollabV2OpenAllChangesDiffResponse,
  CodeCollabV2OpenCurrentDiffRequest,
  CodeCollabV2OpenCurrentDiffResponse,
  CodeCollabV2OpenTextOk,
  CodeCollabV2OpenTextRequest,
  CodeCollabV2SearchFilesOk,
  CodeCollabV2SearchFilesRequest,
  CodeCollabV2OpenTurnDiffRequest,
  CodeCollabV2OpenTurnDiffResponse,
  CodeCollabV2RefreshTextRequest,
  CodeCollabV2RefreshTextResponse,
  CodeCollabV2SaveTextRequest,
  CodeCollabV2SaveTextResponse,
  FilePreviewV3Request,
  FilePreviewV3Response,
} from '@lody/shared';
import type {
  LocalProjectGitStateRpcResponse,
  LocalProjectListBranchesRpcResponse,
} from '@lody/loro-streams-rpc';
import type { WorkspaceWriter } from '../providers/workspace-writer';
import type { CodeCollabFileIndexCache } from '@/lib/code-collab-file-index-cache';
import { readStoredAuthToken } from '@/lib/auth-bootstrap';
import type { RoomSyncState } from '@/lib/room-sync-state';
import { currentWorkspaceIdAtom, currentWorkspaceSlugAtom } from './workspace-context';

/**
 * Control-plane state of a session doc. `history` is deliberately absent: the
 * renderer reads turns through `SessionDocStore.history` (a `ConversationView`)
 * and writes them through `SessionDocStore.sessionData.commands`, so opening a long
 * conversation never materializes the whole list.
 */
export type SessionDocState = Omit<InferType<typeof sessionDocSchema>, 'history'>;
export type SessionDocInput = Omit<InferInputType<typeof sessionDocSchema>, 'history'>;
/** The draft `setState` updaters receive; history is not writable through it. */
export type SessionDocDraft = Omit<SessionDocMeta, 'history'>;
export type PreviewVisualCommentDocState = InferType<typeof previewVisualCommentDocSchema>;
export type PreviewVisualCommentDocInput = InferInputType<typeof previewVisualCommentDocSchema>;

export type SessionDocUpdater =
  | Partial<SessionDocDraft>
  | Partial<SessionDocInput>
  | ((state: SessionDocDraft) => void)
  | ((state: Readonly<SessionDocDraft>) => SessionDocDraft)
  | ((state: Readonly<SessionDocInput>) => SessionDocInput);

export type SessionDocStore = {
  readonly sessionId: SessionId;
  readonly roomId: string;
  /** Immutable history ownership selected from the session catalog. */
  readonly historyBackend: SessionHistoryBackendKind;
  /** The local replica; absent for a remote document, which only main and the engine hold. */
  readonly doc?: LoroDoc;
  readonly firstSynced: Promise<void>;
  acquireSync: () => () => void;
  getSyncState: () => RoomSyncState;
  subscribeSyncState: (listener: (state: RoomSyncState) => void) => () => void;
  getHistorySync?: () => RoostHistorySyncState | undefined;
  subscribeHistorySync?: (listener: () => void) => () => void;
  getState: () => SessionDocState;
  setState: (updater: SessionDocUpdater) => void;
  /**
   * Commits a control-plane change and resolves with the document's frontiers
   * after it. Present on remote documents, whose `setState` only schedules the
   * commit; use `commitSessionState`, which also covers a local replica.
   */
  commitState?: (
    updater: SessionDocUpdater,
    options?: { optimistic?: boolean }
  ) => Promise<{ frontiers: unknown }>;
  subscribe: (listener: (state: SessionDocState) => void) => () => void;
  /** Windowed read access to the session's turns; see `lib/conversation-view`. */
  readonly history: ConversationView;
  /** CRDT-neutral history reads, commands and stored-copy capabilities. */
  readonly sessionData: SessionData;
  dispose: () => void;
  /**
   * Resolves when all pending local CRDT changes have been flushed to the server.
   * Returns immediately if there are no pending changes or transport is not ready.
   *
   * Pass an `AbortSignal` to make the wait cancellable: when the signal aborts,
   * the internal sync lease is released so a debounced room teardown can stop the
   * background join/SSE work instead of keeping it alive until it settles.
   */
  waitUntilSynced: (signal?: AbortSignal) => Promise<void>;
  /**
   * Bounded diagnostics for a conversation that looks stale. Ids, states and
   * timestamps only. The pending-upload probe waits for this replica's
   * queued uploads and settles within `uploadProbeTimeoutMs`.
   */
  inspectSync: (options: { uploadProbeTimeoutMs: number }) => Promise<SessionSyncInspection>;
};

export type SessionSyncInspection = {
  /** The plane whose binding gates this room's readiness. */
  readonly transportId: string;
  /** `null` while no join has produced a subscription. */
  readonly bindingStatus: string | null;
  readonly syncState: RoomSyncState;
  readonly openedAt: number;
  /** Last time a remote import landed in this doc; `null` if none since open. */
  readonly lastRemoteImportAt: number | null;
  /**
   * `waitFor('pending-upload-empty')` outcome; `null` without a subscription.
   * `complete` also when nothing was pending, so it never proves inbound
   * applies are flowing; `timeout` means local changes stayed unsent.
   */
  readonly pendingUploadProbe: string | null;
  readonly leaseCount: number;
  readonly joinInFlight: boolean;
  readonly roomSubPresent: boolean;
};

export type PreviewVisualCommentDocUpdater =
  | Partial<PreviewVisualCommentDocInput>
  | ((state: Readonly<PreviewVisualCommentDocInput>) => PreviewVisualCommentDocInput)
  | ((state: PreviewVisualCommentDocInput) => void);

export type PreviewVisualCommentDocStore = {
  readonly sessionId: SessionId;
  readonly roomId: string;
  readonly doc: LoroDoc;
  readonly firstSynced: Promise<void>;
  getSyncState: () => RoomSyncState;
  subscribeSyncState: (listener: (state: RoomSyncState) => void) => () => void;
  getState: () => PreviewVisualCommentDocState;
  setState: (updater: PreviewVisualCommentDocUpdater) => void;
  subscribe: (listener: (state: PreviewVisualCommentDocState) => void) => () => void;
  dispose: () => void;
  waitUntilSynced: () => Promise<void>;
};

export type ScheduleDocStore = {
  readonly roomId: string;
  readonly firstSynced: Promise<void>;
  getState: () => import('@lody/shared').ScheduleDocument | null;
  subscribe: (listener: () => void) => () => void;
  dispose: () => void;
  waitUntilSynced: () => Promise<void>;
};

export type WorkspaceRuntime = {
  requestPlugin: import('../plugins/workspace-catalog').RequestPlugin;
  requestSessionAutomationControl?: (
    machineId: MachineId,
    sessionId: SessionId,
    requesterUserId: string,
    operation: import('@lody/shared/automations').RemoteAutomationOperation
  ) => Promise<import('@lody/shared/automations').RemoteAutomationResult>;
  /** Local document access is independent of permission to transmit content. */
  waitForContentAdmission?: (signal?: AbortSignal) => Promise<void>;
  /** Encrypted workspaces only: rejects when outbound operations are halted (e.g. upgrade-required). */
  admitSend?: () => Promise<void>;
  /**
   * The workspace slug used for caching the (slug, id) mapping.
   */
  readonly workspaceSlug: string;
  withScheduleStore: <T>(
    scheduleId: string,
    fn: (store: ScheduleDocStore) => Promise<T> | T,
    options?: { create?: boolean; deletion?: boolean }
  ) => Promise<T>;
  acquireScheduleStore: (scheduleId: string) => Promise<ScheduleDocStore>;
  /** Today outline pages and member date indexes (specs/today-outline.md). */
  todayPages: import('../providers/today-page-store-cache').TodayPageStoreCache;
  releaseScheduleStoreRef: (scheduleId: string) => void;
  /**
   * The workspace id used for IndexedDB/WebSocket connections.
   */
  readonly workspaceId: WorkspaceId;
  /** Missing only on older ordinary test/embedded ports; encrypted runtimes set it explicitly. */
  readonly contentMode?: 'plaintext' | 'e2ee';
  /** Host RPC support only; each operation still requires live admission and grants. */
  readonly protectedRpcAvailable?: boolean;
  /** Host-verified ledger role, scoped to this runtime's account and workspace. */
  readonly protectedMemberRole?: {
    get(): 'owner' | 'admin' | 'member' | 'guest' | null;
    subscribe(listener: () => void): () => void;
  };
  /** Encrypted only: verified ledger file role for display gates; machines still authorize. */
  readonly protectedCodeCollabRole?: {
    get(): 'read' | 'write';
    subscribe(listener: () => void): () => void;
  };
  readonly attachmentToken?: () => Promise<string>;
  readonly streamsCodeCollabAccess?: {
    getEpoch(machineId: MachineId): number;
    isPending?(): boolean;
    subscribe(listener: () => void): () => void;
  };
  readonly streamsContent?: import('@lody/shared/workspace-streams-content').WorkspaceStreamsContent;
  readonly localDataScope?: import('../lib/e2ee-local-data').E2eeLocalDataScope;
  readonly shortcutRole?: { get(): 'read' | 'write'; subscribe(listener: () => void): () => void };
  /** The runtime's rooms are owned by the native engine through main (desktop, behind its switch). */
  readonly nativeEngine?: boolean;
  readonly cloudStreamsEnabled?: boolean;
  readonly streamsWebSocketEnabled?: boolean;
  readonly streamsWebSocketAuth?: NonNullable<
    import('@lody/shared').LoroStreamsWebSocketOptions['auth']
  >;
  readonly getWorkspaceStreamsGrant?: (options?: {
    forceRefresh?: boolean;
    previousToken?: string;
    signal?: AbortSignal;
    write?: boolean;
  }) => Promise<{
    token: string;
    gatewayBaseUrl: string;
    bucketId?: string;
    shardHostSuffix?: string;
  }>;
  readonly sendResources: SessionSendResources;
  /** In-memory sends whose attachments are still preparing; lost with the page. */
  readonly pendingSends: PendingSessionSends | null;
  readonly accountId: string | null;
  /**
   * True only when a Machine RPC to this machine provably cannot be sent now
   * (its route needs the network and the browser is offline).
   */
  isMachineRpcUnreachable?: (machineId: MachineId) => boolean;
  isLocalControlMachine?: (machineId: MachineId) => boolean;
  readonly repo: LoroRepo;
  /**
   * This machine's native engine owns the Machine Flock documents of this local-only
   * workspace: a write persisted to the engine is the confirmed state, with no room to sync.
   */
  readonly engineOwnsMachineFlocks?: boolean;
  /** Read targets from the ready metadata source, independently of UI projection. */
  readSessionOperationTargets: (
    sessionId: SessionId,
    operation: SessionOperation
  ) => Promise<[SessionMeta, ...SessionMeta[]]>;
  /**
   * Opens a live containment-target index over the ready metadata source for
   * chunked bulk archiving (`O(N)` scan once + `O(B)` fresh reads per chunk).
   */
  openSessionArchiveTargetIndex?: (options?: {
    yieldSlice?: () => Promise<void>;
  }) => Promise<SessionArchiveTargetIndex>;
  /** Workspace-owned, scoped LRU for owner-session file-index Flock resources. */
  readonly codeCollabFileIndexCache: CodeCollabFileIndexCache;
  /**
   * The authored-write seam. Every durable repo mutation the renderer performs
   * goes through this instead of calling `repo.*` / `sessionStore.setState`
   * directly. Web authors directly. Electron selects per target: remote targets
   * author directly into the cloud plane, while the local target forwards an
   * intent to the CLI, which is its sole author. See
   * `providers/workspace-writer.ts`.
   */
  readonly writer: WorkspaceWriter;
  /** Resolve and register immutable session ownership before opening target rooms. */
  prepareSessionTarget: (
    sessionId: SessionId,
    machineId?: MachineId | null
  ) => Promise<'local' | 'cloud'>;
  /**
   * Room-scoped sync retry for an already-open session store: resolves target
   * ownership first, then rejoins only this session's readiness binding (or
   * pre-empts join backoff) without cold-opening an unleased store or touching
   * other rooms.
   */
  retrySessionSync?: (sessionId: SessionId, machineId?: MachineId | null) => Promise<void>;
  setLocalMachineId: (machineId: MachineId | null) => void;
  setEagerSyncVisibleSessionIds: (
    sourceId: string,
    sessionIds: readonly SessionId[] | null
  ) => void;
  /**
   * Nudge the background eager-sync coordinator to catch up a session in the
   * off-thread worker without materializing a foreground UI store.
   */
  requestSessionPrefetch?: (sessionId: SessionId) => void;
  setAuthToken: (token: string | null) => Promise<void>;
  subscribePromptSuggestion: (
    machineId: MachineId,
    sessionId: SessionId,
    listener: (text: string | null) => void
  ) => () => void;
  subscribeMachineMonitor: (
    machineId: MachineId,
    listener: (snapshot: import('@lody/shared').MachineMonitorSnapshot | null) => void
  ) => () => void;
  forceMachineMonitorSample: (machineId: MachineId) => void;
  /**
   * Publish (or clear, with null) the ephemeral `session-viewing` presence
   * entry for this app instance — the PR poller's activity signal.
   */
  publishSessionViewing: (args: { sessionId: SessionId; userId: string } | null) => void;
  /**
   * Publish (or clear, with null) this app instance's ephemeral
   * `desktop-foreground` presence entry; Hosts skip mobile pushes for that user
   * while it is fresh.
   */
  publishDesktopForeground: (userId: string | null) => void;
  ensureDocStream: (roomId: string) => Promise<void>;
  /**
   * Run `fn` while holding a ref on the session store, so cache eviction cannot
   * dispose + unload the doc mid-use. Prefer this over acquire/release pairs for
   * short-lived reads and writes; releasing only starts the warm-release timer.
   */
  withSessionStore: <T>(
    sessionId: SessionId,
    fn: (store: SessionDocStore) => Promise<T> | T
  ) => Promise<T>;
  releaseSessionStore: (sessionId: SessionId) => Promise<void>;
  acquireSessionStore: (sessionId: SessionId) => Promise<SessionDocStore>;
  /**
   * The session's store if it is already open, synchronously, without taking a
   * reference. Lets a newly mounted conversation render a cached session in
   * its first commit; the consumer still acquires it to keep it alive.
   * Optional: runtimes without a synchronous cache always open asynchronously.
   */
  peekSessionStore?: (sessionId: SessionId) => SessionDocStore | undefined;
  releaseSessionStoreRef: (sessionId: SessionId) => void;
  withPreviewVisualCommentStore: <T>(
    sessionId: SessionId,
    fn: (store: PreviewVisualCommentDocStore) => Promise<T> | T
  ) => Promise<T>;
  releasePreviewVisualCommentStore: (sessionId: SessionId) => Promise<void>;
  acquirePreviewVisualCommentStore: (sessionId: SessionId) => Promise<PreviewVisualCommentDocStore>;
  releasePreviewVisualCommentStoreRef: (sessionId: SessionId) => void;
  sendControl: (message: ClientToServer) => void;
  waitForSessionCreateResponse: (
    sessionId: SessionId,
    options?: { timeoutMs?: number }
  ) => Promise<SessionCreateResponse | null>;
  waitForSessionCancelResponse: (
    sessionId: SessionId,
    options?: { timeoutMs?: number }
  ) => Promise<SessionCancelResponse | null>;
  waitForSessionChatResponse: (
    sessionId: SessionId,
    userTurnId: string,
    options?: { timeoutMs?: number }
  ) => Promise<SessionChatResponse | null>;
  waitForMachineStatusResponse: (
    machineId: MachineId,
    options?: { timeoutMs?: number }
  ) => Promise<MachineStatusResponse | null>;
  waitForMachinePingResponse: (
    machineId: MachineId,
    requestId: string,
    options?: { timeoutMs?: number }
  ) => Promise<MachinePingResponse | null>;
  waitForMachineRestartResponse: (
    machineId: MachineId,
    requestId: string,
    options?: { timeoutMs?: number }
  ) => Promise<MachineRestartResponse | null>;
  waitForMachineUpgradeResponse: (
    machineId: MachineId,
    requestId: string,
    options?: { timeoutMs?: number }
  ) => Promise<MachineUpgradeResponse | null>;
  requestProviderRateLimitsRefresh?: (
    machineId: MachineId,
    configId: AgentConfigId
  ) => Promise<boolean>;
  requestMachineAcpCapabilitiesRefresh: (
    request: Extract<ClientToServer, { type: 'machine/acp-capabilities-refresh' }>,
    options?: {
      signal?: AbortSignal;
      onProgress?: (progress: MachineAcpBinaryProgressMessage) => void;
    }
  ) => Promise<MachineAcpCapabilitiesRefreshResponse | null>;
  waitForMachineAcpAuthenticateResponse: (
    machineId: MachineId,
    requestId: string,
    options?: { timeoutMs?: number }
  ) => Promise<MachineAcpAuthenticateResponse | null>;
  subscribeMachineAcpAuthenticationProgress: (
    machineId: MachineId,
    requestId: string,
    listener: (message: MachineAcpAuthenticationProgressMessage) => void
  ) => () => void;
  waitForMachineAcpBinaryStatusResponse: (
    machineId: MachineId,
    agentType: string,
    options?: { timeoutMs?: number }
  ) => Promise<MachineAcpBinaryStatusResponse | null>;
  waitForMachineAcpBinaryInstallResponse: (
    machineId: MachineId,
    agentType: string,
    options?: { timeoutMs?: number }
  ) => Promise<MachineAcpBinaryInstallResponse | null>;
  subscribeMachineAcpBinaryProgress: (
    machineId: MachineId,
    agentType: string,
    listener: (message: MachineAcpBinaryProgressMessage) => void
  ) => () => void;
  getMachineAcpBinaryProgress: (
    machineId: MachineId,
    agentType: string
  ) => MachineAcpBinaryProgressMessage | null;
  requestSessionCancel: (
    machineId: MachineId,
    sessionId: SessionId,
    turnId: string,
    options?: {
      timeoutMs?: number;
      subagentTaskId?: string;
      cancelId?: string;
      pauseInbox?: boolean;
    }
  ) => Promise<SessionCancelResponse | null>;
  requestSessionInteractions?: (
    machineId: MachineId,
    sessionId: SessionId,
    requesterUserId: string,
    command: import('@lody/shared').InteractionCommand
  ) => Promise<import('@lody/shared').InteractionResult>;
  requestSessionLiveStatus?: (
    machineId: MachineId,
    sessionId: SessionId,
    options?: { timeoutMs?: number }
  ) => Promise<SessionLiveStatusResponse | null>;
  requestSessionSteer: (
    machineId: MachineId,
    args: {
      sessionId: SessionId;
      expectedTurnId: string;
      userTurnId: string;
      userId: string;
      timestamp: string;
      inputConfig: SessionTurnInputConfig;
    },
    options?: { timeoutMs?: number }
  ) => Promise<SessionSteerResponse | null>;
  requestSessionGoal: (
    machineId: MachineId,
    args: {
      sessionId: SessionId;
      action: SessionGoalAction;
      objective?: string;
      userId: string;
    },
    options?: { timeoutMs?: number }
  ) => Promise<SessionGoalResponse | null>;
  requestSessionTerminate: (
    machineId: MachineId,
    sessionId: SessionId,
    options?: { timeoutMs?: number }
  ) => Promise<import('@lody/shared').SessionTerminateResponse | null>;
  requestSessionFork: (
    machineId: MachineId,
    args: import('@lody/shared').SessionForkSpec,
    options?: { timeoutMs?: number }
  ) => Promise<import('@lody/shared').SessionForkResponse | null>;
  requestSessionGenerateTitle: (
    machineId: MachineId,
    args: import('@lody/shared').SessionGenerateTitleSpec,
    options?: { timeoutMs?: number }
  ) => Promise<import('@lody/shared').SessionGenerateTitleResponse | null>;
  requestSessionEditAndResend: (
    machineId: MachineId,
    args: import('@lody/shared').SessionEditAndResendSpec,
    options?: { timeoutMs?: number }
  ) => Promise<import('@lody/shared').SessionEditAndResendResponse | null>;
  requestSessionDispatchTurn: (
    machineId: MachineId,
    args: {
      sessionId: SessionId;
      userTurnId: string;
      userId: string;
      timestamp: string;
      inputConfig: SessionTurnInputConfig;
    },
    options?: { timeoutMs?: number }
  ) => Promise<SessionDispatchTurnResponse | null>;
  /** Encrypted only: this device's signed schedule declaration, written in the same commit. */
  signScheduleDeclaration?: (
    document: Pick<import('@lody/shared').ScheduleDocument, 'definition' | 'prompt' | 'message'>,
    manualRunKey?: string
  ) => Promise<string>;
  /** Encrypted only: this device's signed permission response, written beside the outcome. */
  signPermissionResponse?: (
    input: import('@lody/platform').SignPermissionResponseInput
  ) => Promise<string>;
  /** Native original preparation plus an encrypted acceleration attempt; durable activation remains independent. */
  prepareEncryptedDispatch?: (
    machineId: string,
    input: import('@lody/shared/e2ee-rpc').E2eeDispatchInput
  ) => Promise<{
    original: import('@lody/shared/e2ee-rpc').E2eePreparedDispatch;
    send: () => Promise<import('@lody/shared/e2ee-rpc').E2eeDispatchAck | null>;
  }>;
  requestSessionPreviewCreate: (
    machineId: MachineId,
    sessionId: SessionId,
    requestedByUserId: string,
    target: PreviewTarget,
    approval: PreviewTargetApproval,
    options?: { restart?: boolean; timeoutMs?: number }
  ) => Promise<SessionPreviewCreateResponse | null>;
  resolveMachineTargetPlane: (
    machineId: MachineId,
    options?: { timeoutMs?: number }
  ) => Promise<'local' | 'cloud'>;
  requestSessionPreviewEndpointAcquire: (
    machineId: MachineId,
    sessionId: SessionId,
    requestedByUserId: string,
    target: PreviewTarget,
    options?: { timeoutMs?: number }
  ) => Promise<SessionPreviewEndpointAcquireResponse | null>;
  requestSessionPreviewEndpointRelease: (
    machineId: MachineId,
    sessionId: SessionId,
    endpointId: string,
    options?: { timeoutMs?: number }
  ) => Promise<SessionPreviewEndpointReleaseResponse | null>;
  /**
   * File Preview v3: read one file from the machine. Never activates Code Collab
   * there, and always resolves (transport failures come back as `status: 'error'`).
   */
  requestFileDownloadChunk: (
    machineId: MachineId,
    request: FileDownloadRequest,
    ownerSessionId?: string
  ) => Promise<FileDownloadResponse>;
  requestFilePreview: (
    machineId: MachineId,
    request: Omit<FilePreviewV3Request, 'v'>,
    options?: {
      timeoutMs?: number;
      ownerSessionId?: SessionId | string;
      workspaceRoot?: string | null;
    }
  ) => Promise<FilePreviewV3Response | LocalFilePreviewResource>;
  /**
   * Electron-only initial Code Collab tree/current-All-Changes snapshot. This
   * never falls back to the cloud Machine RPC transport.
   */
  requestLocalCodeCollabFileIndex: (
    machineId: MachineId,
    request: CodeCollabV2FileIndexRequest,
    options?: { timeoutMs?: number; ownerSessionId?: SessionId | string }
  ) => Promise<CodeCollabV2FileIndexSnapshot | CodeCollabV2Error | null>;
  requestLocalCodeCollabV3Context: (
    machineId: MachineId,
    params: CodeCollabV3ContextRequest,
    options?: { timeoutMs?: number; ownerSessionId?: SessionId | string }
  ) => Promise<CodeCollabV3ContextResponse | null>;
  requestLocalCodeCollabV3Query: (
    machineId: MachineId,
    params: CodeCollabV3QueryRequest,
    options?: { timeoutMs?: number; ownerSessionId?: SessionId | string }
  ) => Promise<CodeCollabV3QueryResponse | null>;
  requestLocalCodeCollabV3Read?: (
    machineId: MachineId,
    params: CodeCollabV3ReadRequest,
    options?: { timeoutMs?: number; ownerSessionId?: SessionId | string }
  ) => Promise<CodeCollabV3ReadResponse | null>;
  requestLocalCodeCollabV3Diff: (
    machineId: MachineId,
    params: CodeCollabV3DiffRequest,
    options?: { timeoutMs?: number; ownerSessionId?: SessionId | string }
  ) => Promise<CodeCollabV3DiffResponse | null>;
  requestLocalCodeCollabV3DiffRead?: (
    machineId: MachineId,
    params: CodeCollabV3DiffReadRequest,
    options?: { timeoutMs?: number; ownerSessionId?: SessionId | string }
  ) => Promise<CodeCollabV3DiffReadResponse | null>;
  requestLocalCodeCollabV3Save?: (
    machineId: MachineId,
    params: CodeCollabV3SaveRequest,
    options?: { timeoutMs?: number; ownerSessionId?: SessionId | string }
  ) => Promise<CodeCollabV3SaveResponse | null>;
  requestCodeCollabV3Context?: (
    plane: CodeCollabV3Plane,
    machineId: MachineId,
    params: CodeCollabV3ContextRequest,
    options?: { timeoutMs?: number; ownerSessionId?: SessionId | string }
  ) => Promise<CodeCollabV3ContextResponse | null>;
  requestCodeCollabV3Query?: (
    plane: CodeCollabV3Plane,
    machineId: MachineId,
    params: CodeCollabV3QueryRequest,
    options?: { timeoutMs?: number; ownerSessionId?: SessionId | string }
  ) => Promise<CodeCollabV3QueryResponse | null>;
  requestCodeCollabV3Read?: (
    plane: CodeCollabV3Plane,
    machineId: MachineId,
    params: CodeCollabV3ReadRequest,
    options?: { timeoutMs?: number; ownerSessionId?: SessionId | string }
  ) => Promise<CodeCollabV3ReadResponse | null>;
  requestCodeCollabV3Diff?: (
    plane: CodeCollabV3Plane,
    machineId: MachineId,
    params: CodeCollabV3DiffRequest,
    options?: { timeoutMs?: number; ownerSessionId?: SessionId | string }
  ) => Promise<CodeCollabV3DiffResponse | null>;
  requestCodeCollabV3DiffRead?: (
    plane: CodeCollabV3Plane,
    machineId: MachineId,
    params: CodeCollabV3DiffReadRequest,
    options?: { timeoutMs?: number; ownerSessionId?: SessionId | string }
  ) => Promise<CodeCollabV3DiffReadResponse | null>;
  requestCodeCollabV3Save?: (
    plane: CodeCollabV3Plane,
    machineId: MachineId,
    params: CodeCollabV3SaveRequest,
    options?: { timeoutMs?: number; ownerSessionId?: SessionId | string }
  ) => Promise<CodeCollabV3SaveResponse | null>;
  requestCodeCollabOpenText: (
    machineId: MachineId,
    request: CodeCollabV2OpenTextRequest,
    options?: { timeoutMs?: number; ownerSessionId?: SessionId | string }
  ) => Promise<CodeCollabV2OpenTextOk | CodeCollabV2Error | null>;
  requestCodeCollabRefreshText: (
    machineId: MachineId,
    request: CodeCollabV2RefreshTextRequest,
    options?: { timeoutMs?: number; ownerSessionId?: SessionId | string }
  ) => Promise<CodeCollabV2RefreshTextResponse | CodeCollabV2Error | null>;
  requestCodeCollabSaveText: (
    machineId: MachineId,
    request: CodeCollabV2SaveTextRequest,
    options?: { timeoutMs?: number; ownerSessionId?: SessionId | string }
  ) => Promise<CodeCollabV2SaveTextResponse | CodeCollabV2Error | null>;
  getDiffBlobTransportOptions: (
    machineId: MachineId
  ) => Promise<{ supported: boolean; scope: string; persist: boolean }>;
  requestCodeCollabOpenDiffManifest: (
    machineId: MachineId,
    request: CodeCollabOpenDiffManifestRequest,
    options?: { timeoutMs?: number; ownerSessionId?: SessionId | string }
  ) => Promise<CodeCollabOpenDiffManifestResponse | CodeCollabV2Error | null>;
  requestCodeCollabReadBlob: (
    machineId: MachineId,
    request: CodeCollabReadBlobRequest,
    options?: { timeoutMs?: number; ownerSessionId?: SessionId | string }
  ) => Promise<CodeCollabReadBlobResponse | CodeCollabV2Error | null>;
  requestCodeCollabOpenCurrentDiff: (
    machineId: MachineId,
    request: CodeCollabV2OpenCurrentDiffRequest,
    options?: { timeoutMs?: number; ownerSessionId?: SessionId | string }
  ) => Promise<CodeCollabV2OpenCurrentDiffResponse | CodeCollabV2Error | null>;
  requestCodeCollabOpenAllChangesDiff: (
    machineId: MachineId,
    request: CodeCollabV2OpenAllChangesDiffRequest,
    options?: { timeoutMs?: number; ownerSessionId?: SessionId | string }
  ) => Promise<CodeCollabV2OpenAllChangesDiffResponse | CodeCollabV2Error | null>;
  requestCodeCollabOpenTurnDiff: (
    machineId: MachineId,
    request: CodeCollabV2OpenTurnDiffRequest,
    options?: { timeoutMs?: number; ownerSessionId?: SessionId | string }
  ) => Promise<CodeCollabV2OpenTurnDiffResponse | CodeCollabV2Error | null>;
  requestCodeCollabInitDirectory: (
    machineId: MachineId,
    request: CodeCollabV2InitDirectoryRequest,
    options?: { timeoutMs?: number; ownerSessionId?: SessionId | string }
  ) => Promise<CodeCollabV2InitDirectoryOk | CodeCollabV2Error | null>;
  requestCodeCollabSearchFiles?: (
    machineId: MachineId,
    request: CodeCollabV2SearchFilesRequest,
    options?: { timeoutMs?: number; ownerSessionId?: SessionId | string }
  ) => Promise<CodeCollabV2SearchFilesOk | CodeCollabV2Error | null>;
  requestCodeCollabListDir?: (
    machineId: MachineId,
    request: CodeCollabV2ListDirRequest,
    options?: { timeoutMs?: number; ownerSessionId?: SessionId | string }
  ) => Promise<CodeCollabV2ListDirOk | CodeCollabV2Error | null>;
  requestCodeCollabCheckPaths?: (
    machineId: MachineId,
    request: CodeCollabV2CheckPathsRequest,
    options?: { timeoutMs?: number; ownerSessionId?: SessionId | string }
  ) => Promise<CodeCollabV2CheckPathsOk | CodeCollabV2Error | null>;
  requestCodeCollabLspDefinition: (
    machineId: MachineId,
    request: {
      readonly sessionId: SessionId;
      readonly path: string;
      readonly line?: number;
      readonly character?: number;
    },
    options?: { timeoutMs?: number; ownerSessionId?: SessionId | string }
  ) => Promise<CodeCollabV2LspUnsupported | CodeCollabV2Error | null>;
  requestCodeCollabLspReferences: (
    machineId: MachineId,
    request: {
      readonly sessionId: SessionId;
      readonly path: string;
      readonly line?: number;
      readonly character?: number;
    },
    options?: { timeoutMs?: number; ownerSessionId?: SessionId | string }
  ) => Promise<CodeCollabV2LspUnsupported | CodeCollabV2Error | null>;
  requestSessionPreviewStatus: (
    machineId: MachineId,
    sessionId: SessionId,
    requestedByUserId: string,
    options?: { renewEndpointId?: string; timeoutMs?: number }
  ) => Promise<import('@lody/shared').SessionPreviewStatusResponse | null>;
  requestSessionPreviewRevoke: (
    machineId: MachineId,
    sessionId: SessionId,
    requestedByUserId: string,
    options?: { reason?: string; stopProcess?: boolean; timeoutMs?: number }
  ) => Promise<SessionPreviewRevokeResponse | null>;
  requestLocalProjectGitState: (
    machineId: MachineId,
    localProjectId: LocalProjectId,
    requestedByUserId: string,
    options?: { timeoutMs?: number }
  ) => Promise<LocalProjectGitStateRpcResponse | null>;
  requestLocalProjectBranches: (
    machineId: MachineId,
    localProjectId: LocalProjectId,
    requestedByUserId: string,
    options?: { query?: string; limit?: number; cursor?: string; timeoutMs?: number }
  ) => Promise<LocalProjectListBranchesRpcResponse | null>;
  /** Read-only `.gitmodules` probe of one local project, for the Project group editor. */
  requestProjectProbeLocalMember: (
    machineId: MachineId,
    localProjectId: LocalProjectId,
    requestedByUserId: string,
    options?: { timeoutMs?: number }
  ) => Promise<ProjectProbeLocalMemberResult | null>;
  requestLocalProjectControl: (
    request: LocalProjectControlRequest,
    options?: { timeoutMs?: number }
  ) => Promise<LocalProjectControlResponse | null>;
  requestLocalMcpTools: (
    machineId: MachineId,
    server: WorkspaceMcpServerMeta,
    requesterUserId?: string
  ) => Promise<McpToolListResult>;
  requestLocalSorbetCredentials: (
    machineId: MachineId,
    request:
      | Pick<
          Extract<
            import('@lody/shared').LocalMachineRpcRequest,
            { method: 'sorbet/credentials-list' }
          >,
          'method' | 'params'
        >
      | Pick<
          Extract<
            import('@lody/shared').LocalMachineRpcRequest,
            { method: 'sorbet/credentials-logout' }
          >,
          'method' | 'params'
        >
  ) => Promise<import('@lody/shared/local-machine-rpc').SorbetCredentialsResult>;
  requestLocalSorbetProviders: (
    machineId: MachineId,
    request:
      | Pick<
          Extract<
            import('@lody/shared').LocalMachineRpcRequest,
            { method: 'sorbet/providers-list' }
          >,
          'method' | 'params'
        >
      | Pick<
          Extract<
            import('@lody/shared').LocalMachineRpcRequest,
            { method: 'sorbet/providers-create' }
          >,
          'method' | 'params'
        >
      | Pick<
          Extract<
            import('@lody/shared').LocalMachineRpcRequest,
            { method: 'sorbet/providers-update' }
          >,
          'method' | 'params'
        >
      | Pick<
          Extract<
            import('@lody/shared').LocalMachineRpcRequest,
            { method: 'sorbet/providers-delete' }
          >,
          'method' | 'params'
        >
      | Pick<
          Extract<
            import('@lody/shared').LocalMachineRpcRequest,
            { method: 'sorbet/providers-refresh' }
          >,
          'method' | 'params'
        >
      | Pick<
          Extract<import('@lody/shared').LocalMachineRpcRequest, { method: 'sorbet/models-list' }>,
          'method' | 'params'
        >
      | Pick<
          Extract<
            import('@lody/shared').LocalMachineRpcRequest,
            { method: 'sorbet/provider-endpoints-list' }
          >,
          'method' | 'params'
        >
      | Pick<
          Extract<
            import('@lody/shared').LocalMachineRpcRequest,
            { method: 'sorbet/provider-endpoints-set' }
          >,
          'method' | 'params'
        >
      | Pick<
          Extract<
            import('@lody/shared').LocalMachineRpcRequest,
            { method: 'sorbet/provider-endpoints-reset' }
          >,
          'method' | 'params'
        >
      | Pick<
          Extract<
            import('@lody/shared').LocalMachineRpcRequest,
            { method: 'sorbet/local-providers-probe' }
          >,
          'method' | 'params'
        >
      | Pick<
          Extract<
            import('@lody/shared').LocalMachineRpcRequest,
            { method: 'sorbet/provider-accounts-list' }
          >,
          'method' | 'params'
        >
      | Pick<
          Extract<
            import('@lody/shared').LocalMachineRpcRequest,
            { method: 'sorbet/provider-accounts-create' }
          >,
          'method' | 'params'
        >
      | Pick<
          Extract<
            import('@lody/shared').LocalMachineRpcRequest,
            { method: 'sorbet/provider-accounts-update' }
          >,
          'method' | 'params'
        >
      | Pick<
          Extract<
            import('@lody/shared').LocalMachineRpcRequest,
            { method: 'sorbet/provider-accounts-delete' }
          >,
          'method' | 'params'
        >
  ) => Promise<import('@lody/shared/local-machine-rpc').SorbetProvidersResult>;
  /** Machine-wide Sorbet Host settings; machine-scoped, no configId. */
  requestLocalSorbetHostSettings: (
    machineId: MachineId,
    request:
      | Pick<
          Extract<
            import('@lody/shared').LocalMachineRpcRequest,
            { method: 'sorbet/host-settings-get' }
          >,
          'method' | 'params'
        >
      | Pick<
          Extract<
            import('@lody/shared').LocalMachineRpcRequest,
            { method: 'sorbet/host-settings-update' }
          >,
          'method' | 'params'
        >
  ) => Promise<import('@lody/shared/local-machine-rpc').SorbetHostSettingsResult>;
  /** Machine-wide Sorbet/Pi plugin discovery and `plugins.json` configuration. */
  requestLocalSorbetPlugins?: (
    machineId: MachineId,
    request:
      | Pick<
          Extract<import('@lody/shared').LocalMachineRpcRequest, { method: 'sorbet/plugins-scan' }>,
          'method' | 'params'
        >
      | Pick<
          Extract<
            import('@lody/shared').LocalMachineRpcRequest,
            { method: 'sorbet/plugins-config-get' }
          >,
          'method' | 'params'
        >
      | Pick<
          Extract<
            import('@lody/shared').LocalMachineRpcRequest,
            { method: 'sorbet/plugins-config-update' }
          >,
          'method' | 'params'
        >
      | Pick<
          Extract<
            import('@lody/shared').LocalMachineRpcRequest,
            { method: 'sorbet/plugins-entry-configure' }
          >,
          'method' | 'params'
        >
  ) => Promise<import('@lody/shared/local-machine-rpc').SorbetPluginsResult>;
  requestLocalMcpAuthentication: (
    machineId: MachineId,
    params: Extract<
      import('@lody/shared').LocalMachineRpcRequest,
      { method: 'mcp/authentication' }
    >['params']
  ) => Promise<import('@lody/shared').McpAuthenticationResult>;
  requestMachineBugReport: (
    machineId: MachineId,
    args: {
      description: string;
      reporterUserId: string;
      requestToken: string;
      /** Dropped for a machine that does not advertise `bugReportClientLog`. */
      clientLog?: BugReportClientLog;
    },
    options?: { timeoutMs?: number }
  ) => Promise<MachineBugReportResponse | null>;
  requestMemoryProvider: (
    machineId: MachineId,
    request: MemoryProviderRequest
  ) => Promise<MemoryProviderResponse>;
  requestMemoryRepo: (
    machineId: MachineId,
    request: MachineMemoryRepoRequest
  ) => Promise<MachineMemoryRepoResponse>;
  requestMachineAgentConfig: (
    machineId: MachineId,
    operation: import('@lody/shared').AgentConfigControlOperation
  ) => Promise<import('@lody/shared').AgentConfigControlResult>;
  requestMachineGitHostControl: (
    machineId: MachineId,
    operation: import('@lody/shared').MachineGitHostControlOperation
  ) => Promise<import('@lody/shared').MachineGitHostControlResult>;
  requestMachineBotTriggers: (
    machineId: MachineId,
    operation: import('@lody/shared').MachineBotTriggersOperation
  ) => Promise<import('@lody/shared').SessionBotTriggersResponse>;
  requestMachinePiExtensions: (
    machineId: MachineId,
    options?: { configId?: AgentConfigId }
  ) => Promise<MachinePiExtensionsResponse>;
  requestMachineListForkConflicts?: (
    targetMachineId: string,
    options?: { readonly timeoutMs?: number; readonly signal?: AbortSignal }
  ) => Promise<import('@lody/shared/local-machine-rpc').LocalMachineRpcResponse>;
  requestMachineResolveForkClaim?: (input: {
    readonly targetMachineId: string;
    readonly targetMachineDeviceIdHex: string;
    readonly conflictSignerDeviceIdHex: string;
    readonly conflictPosition: number;
    readonly localHeadHex: string;
    readonly claimedHeadHex: string;
    readonly requestIdHex?: string;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
  }) => Promise<import('@lody/shared/local-machine-rpc').LocalMachineRpcResponse>;
  resolveMachinePendingForkConflicts?: (
    targetMachineId: string,
    options?: {
      readonly targetMachineDeviceIdHex?: string;
      readonly conflicts?: ReadonlyArray<{
        readonly conflictSignerDeviceId: string;
        readonly conflictPosition: number;
        readonly localHead: string;
        readonly claimedHead: string;
      }>;
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
    }
  ) => Promise<{
    readonly resolved: number;
    readonly pendingOwnerConflicts: number;
    readonly resumed: boolean;
  }>;
  /**
   * The one `ios-simulator/control` Machine RPC. Local machines are reached
   * directly; remote ones with a preview-control proof for the exact command.
   * Transport failures resolve as `{ success: false, error: 'failed' }`.
   */
  requestIosSimulatorControl: (request: {
    machineId: MachineId;
    sessionId: SessionId;
    requestedByUserId: string;
    command: import('@lody/shared').IosSimulatorCommand;
    timeoutMs?: number;
  }) => Promise<import('@lody/shared').IosSimulatorResponse>;
  requestAndroidEmulatorControl: (request: {
    machineId: MachineId;
    sessionId: SessionId;
    requestedByUserId: string;
    command: import('@lody/shared').AndroidEmulatorCommand;
    timeoutMs?: number;
  }) => Promise<import('@lody/shared').AndroidEmulatorResponse>;
  dispose: () => Promise<void>;
};

export const runtimeAtom = atom<WorkspaceRuntime | null>(null);

/**
 * Why the last attempt to create a runtime rejected, kept until the next
 * attempt. Only the error name is kept: a message can carry stream URLs.
 */
export type WorkspaceRuntimeInitFailure = {
  workspaceSlug: string;
  errorType: string;
  /** Present only when content-mode admission failed. Encryption wording is shown
   * only when the workspace is known to be encrypted or encrypted creation is on. */
  modeAdmission?: { knownEncrypted: boolean; workspaceId?: string };
  /** Present for encrypted access loss, so the gate can route to re-pairing. */
  workspaceId?: string;
  /** This device cannot open the encrypted workspace by itself and the login is still
   * unconfirmed. Initialization retries once the same account is signed in. */
  awaitingLogin?: true;
};

export const workspaceRuntimeInitFailureAtom = atom<WorkspaceRuntimeInitFailure | null>(null);

/** Reattempt first workspace mode admission without reloading the whole app. */
export const workspaceModeAdmissionRetryAtom = atom(0);

export type ActiveWorkspaceRuntimeState =
  | { status: 'ready'; runtime: WorkspaceRuntime }
  | {
      status: 'pending' | 'stale';
      runtime: null;
      rawRuntime: WorkspaceRuntime | null;
      reason: 'missing-runtime' | 'workspace-slug-mismatch' | 'workspace-id-mismatch';
    };

export function resolveActiveWorkspaceRuntimeState({
  runtime,
  workspaceId,
  workspaceSlug,
}: {
  runtime: WorkspaceRuntime | null;
  workspaceId: WorkspaceId | null;
  workspaceSlug: string | null;
}): ActiveWorkspaceRuntimeState {
  if (!runtime) {
    return { status: 'pending', runtime: null, rawRuntime: null, reason: 'missing-runtime' };
  }
  // The route slug is the earliest reliable workspace identity. Rejected:
  // treating `currentWorkspaceIdAtom` as authoritative here blocks offline-first
  // startup because it can briefly hold the previous server id during route switches.
  if (workspaceSlug && runtime.workspaceSlug !== workspaceSlug) {
    return {
      status: 'stale',
      runtime: null,
      rawRuntime: runtime,
      reason: 'workspace-slug-mismatch',
    };
  }
  if (workspaceSlug) {
    return { status: 'ready', runtime };
  }
  if (workspaceId && runtime.workspaceId !== workspaceId) {
    return {
      status: 'stale',
      runtime: null,
      rawRuntime: runtime,
      reason: 'workspace-id-mismatch',
    };
  }
  return { status: 'ready', runtime };
}

export const activeWorkspaceRuntimeStateAtom = atom((get) =>
  resolveActiveWorkspaceRuntimeState({
    runtime: get(runtimeAtom),
    workspaceId: get(currentWorkspaceIdAtom),
    workspaceSlug: get(currentWorkspaceSlugAtom),
  })
);

export const activeWorkspaceRuntimeAtom = atom((get) => {
  const state = get(activeWorkspaceRuntimeStateAtom);
  return state.status === 'ready' ? state.runtime : null;
});

export const authTokenAtom = atom<string | null>(readStoredAuthToken());
