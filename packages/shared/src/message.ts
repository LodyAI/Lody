import type { ManagedDaemonUpdateStatus, ManagedDaemonUpgradeOptions } from './daemon-update';
import type { ProjectLocalMemberProbe, SessionProjectRun } from './workspace-project';
import type {
  MachineId,
  ACPSessionConfig,
  SessionId,
  WorkspaceId,
  ProjectRef,
  LocalProjectId,
  LocalProjectBranchListResult,
  LocalProjectGitState,
  LocalProjectHistoryCatalogItem,
  LocalProjectHistoryProvider,
  WorktreeCleanupScriptConfig,
  WorktreeSetupScriptConfig,
  AgentConfigId,
  AgentConfigCliType,
  SessionImageGroupContent,
  SessionImagePayload,
  SessionFilePayload,
  SessionHistoryInput,
  SessionHistoryChange,
  SessionTurnInputConfig,
  AcpCapabilityCacheEntry,
  AcpAuthMethodSummary,
  SessionGoalAction,
} from '.';
import type {
  PreviewCandidateReportRequest,
  PreviewCandidateReportResponse,
  SessionPreviewCreateRequest,
  SessionPreviewCreateResponse,
  SessionPreviewRevokeRequest,
  SessionPreviewRevokeResponse,
  SessionPreviewStatusRequest,
  SessionPreviewStatusResponse,
} from './preview';
import type { ProjectSkillsResult } from './acp/skills';
import type { RpcSecretPublicKeyV2 } from './rpc-secret';
import type { SessionHistoryContentPatch } from './session-data/history-patches';
import type { BugReportClientLog } from './bug-report';
import type { RequestPermissionRequest, RequestPermissionResponse } from '@agentclientprotocol/sdk';

export type PermissionOutcome = RequestPermissionResponse['outcome'] & {
  _meta?: Record<string, unknown> | null;
};

export type {
  PreviewCandidateReportRequest,
  PreviewCandidateReportResponse,
  SessionPreviewCreateRequest,
  SessionPreviewCreateResponse,
  SessionPreviewEndpointAcquireResponse,
  SessionPreviewEndpointReleaseResponse,
  SessionPreviewRevokeRequest,
  SessionPreviewRevokeResponse,
  SessionPreviewStatusRequest,
  SessionPreviewStatusResponse,
} from './preview';

export type SessionStartMeta = {
  fromFeedbackPostId?: string;
};

export interface SessionCreateRequest {
  type: 'session/create';
  sessionId: SessionId;
  machineId: MachineId;
  workspaceId: WorkspaceId;
  project?: ProjectRef;
  projectRun?: SessionProjectRun;
  meta?: SessionStartMeta;
  acpSessionConfig: ACPSessionConfig;
  worktreeSetup?: WorktreeSetupScriptConfig;
  worktreeCleanup?: WorktreeCleanupScriptConfig;
  env?: Record<string, string>;
  /** Optional first user message history entry id for CRDT-driven dispatch tracking. */
  userTurnId?: string;
  userId: string;
  userName: string;
  userEmail: string;
  /** If set, this is a child tab session that should reuse the parent's workspace directory. */
  parentSessionId?: SessionId;
}

export type SessionCreateResponse = {
  type: 'session/create_response';
  sessionId: SessionId;
  success: boolean;
  error?: string;
};

export type SessionCreateAck = {
  type: 'session/create_ack';
  sessionId: SessionId;
};

export type SessionTerminateResponse = {
  type: 'session/terminate_response';
  sessionId: SessionId;
  success: boolean;
  error?: string;
};

export type SessionChatRequest = {
  type: 'session/chat';
  sessionId: SessionId;
  machineId: MachineId;
  workspaceId: WorkspaceId;
  project?: ProjectRef;
  acpSessionConfig: ACPSessionConfig;
  /** User message history entry id (used for diff attribution + resume replay filtering) */
  userTurnId: string;
  userId: string;
  userName: string;
  userEmail: string;
};

export interface SessionChatResponse {
  type: 'session/chat_response';
  sessionId: SessionId;
  /** User message history entry id - correlates response to original request */
  userTurnId: string;
  success: boolean;
  error?: string;
}

export type SessionChatAck = {
  type: 'session/chat_ack';
  sessionId: SessionId;
  userTurnId: string;
};

export interface SessionCancelRequest {
  type: 'session/cancel';
  sessionId: SessionId;
  machineId: MachineId;
  workspaceId: WorkspaceId;
  /** Target assistant turn id. This is intentionally not the userTurnId. */
  turnId: string;
  /** Shared identity for the Stop RPC and its durable fallback. */
  cancelId?: string;
  /** Internal cancellation does not persist a user message pause. */
  pauseInbox?: boolean;
  /** When present, cancel only this native subagent; never cancel the parent turn. */
  subagentTaskId?: string;
}

export interface SessionCancelResponse {
  type: 'session/cancel_response';
  sessionId: SessionId;
  success: boolean;
  error?: string;
}

export interface SessionSteerRequest {
  type: 'session/steer';
  sessionId: SessionId;
  machineId: MachineId;
  workspaceId: WorkspaceId;
  /** The assistant turn that must still own the in-flight ACP prompt. */
  expectedTurnId: string;
  userTurnId: string;
  userId: string;
  timestamp: string;
  inputConfig: SessionTurnInputConfig;
}

export interface SessionSteerResponse {
  type: 'session/steer_response';
  sessionId: SessionId;
  userTurnId: string;
  /** True only after adapter activation and CLI turn-ownership commit. */
  applied: boolean;
  /** The daemon owns recovery; clients must not republish a dispatch pointer. */
  recoveryOwned?: boolean;
  disposition:
    | 'applied'
    | 'unsupported'
    | 'no-active-turn'
    | 'stale-turn'
    | 'busy'
    | 'delivery-unknown'
    /** Proven undelivered, but durable promotion failed; clients may repair dispatch. */
    | 'promotion-failed'
    | 'error';
  error?: string;
}

/**
 * Answer to a goal control request.
 *
 * `accepted` means the machine took responsibility for the action, including
 * when it is queued. `disposition` says how it reached the agent, which the
 * caller cannot otherwise see: `applied` completed out of band, `turn_started`
 * runs inside a prompt Lody just opened, and `queued` waits for the turn that
 * currently owns the session's prompt slot.
 */
export interface SessionGoalResponse {
  type: 'session/goal_response';
  sessionId: SessionId;
  action: SessionGoalAction;
  accepted: boolean;
  disposition: 'applied' | 'turn_started' | 'queued' | 'unsupported' | 'error';
  error?: string;
}

export interface PermissionRequestMessage {
  type: 'session/permission_request';
  sessionId: SessionId;
  requestId: string;
  request: RequestPermissionRequest;
}

export interface PermissionResponseMessage {
  type: 'session/permission_response';
  sessionId: SessionId;
  requestId: string;
  outcome: PermissionOutcome;
}

export interface MachineResourceInfo {
  totalMemoryGB: number;
  usedMemoryGB: number;
  freeMemoryGB: number;
  totalCpus: number;
  cpuUsagePercent: number;
}

export interface MachineStatusRequest {
  type: 'machine/status';
  machineId: MachineId;
  workspaceId: WorkspaceId;
  /** Only for daemons advertising `machineDiskStatus`. */
  includeDisk?: true;
  includeDaemonUpdate?: true;
}

export type MachineLifecycleLaunchMode = 'daemon' | 'foreground' | 'electron' | 'unknown';

export type MachineLifecycleUnsupportedReason = 'not_daemon' | 'electron' | 'unsupported_install';

export interface MachineLifecycleCapability {
  launchMode: MachineLifecycleLaunchMode;
  canRemoteRestart: boolean;
  canRemoteUpgrade: boolean;
  reason?: MachineLifecycleUnsupportedReason;
}

export interface MachineStatusResponse {
  type: 'machine/status_response';
  machineId: MachineId;
  success: boolean;
  resources?: MachineResourceInfo;
  /** Sent only when the request asked with `includeDisk`. */
  disk?: { totalGB: number; freeGB: number; usedPercent: number };
  lifecycle?: MachineLifecycleCapability;
  daemonUpdate?: ManagedDaemonUpdateStatus | null;
  error?: string;
}

export interface MachinePreviewControlResponse {
  type: 'machine/preview-control_response';
  machineId: MachineId;
  success: boolean;
  runtimeNonce?: string;
  error?: string;
}

export interface MachinePingRequest {
  type: 'machine/ping';
  machineId: MachineId;
  workspaceId: WorkspaceId;
  requestId: string;
}

export interface MachinePingResponse {
  type: 'machine/ping_response';
  machineId: MachineId;
  requestId: string;
  success: boolean;
  message?: 'pong';
  error?: string;
}

export type MachineLifecycleDisposition =
  | 'accepted'
  | 'already_pending'
  | 'unauthorized'
  | 'invalid_target'
  | 'unsupported_launch_mode'
  | 'unsupported_install'
  | 'error';

export interface MachineRestartRequest {
  type: 'machine/restart';
  /** Restore an owned, retired installation identity before the next worker starts. */
  restoreMachineId?: MachineId;
  machineId: MachineId;
  workspaceId: WorkspaceId;
  requesterUserId: string;
  /** Signed requester proof minted by the backend for this lifecycle request. */
  requestToken: string;
  /** Client-generated operation id bound into requestToken for replay defense. */
  requestId: string;
}

export interface MachineRestartResponse {
  type: 'machine/restart_response';
  machineId: MachineId;
  requestId: string;
  success: boolean;
  accepted: boolean;
  disposition: MachineLifecycleDisposition;
  error?: string;
}

export interface MachineUpgradeRequest {
  type: 'machine/upgrade';
  machineId: MachineId;
  workspaceId: WorkspaceId;
  requesterUserId: string;
  /** Signed requester proof minted by the backend for this lifecycle request. */
  requestToken: string;
  /** Client-generated operation id bound into requestToken for replay defense. */
  requestId: string;
  /** Defaults to `latest`; exact semver-like versions are also accepted. */
  targetVersion?: string;
  upgrade?: ManagedDaemonUpgradeOptions;
}

export interface MachineUpgradeResponse {
  type: 'machine/upgrade_response';
  machineId: MachineId;
  requestId: string;
  success: boolean;
  accepted: boolean;
  disposition: MachineLifecycleDisposition;
  currentVersion?: string;
  targetVersion?: string;
  error?: string;
}

export interface MachineProviderRateLimitsRefreshRequest {
  type: 'machine/provider-rate-limits-refresh';
  machineId: MachineId;
  workspaceId: WorkspaceId;
  configId: AgentConfigId;
}

export interface MachineProviderRateLimitsRefreshResponse {
  type: 'machine/provider-rate-limits-refresh_response';
  machineId: MachineId;
  configId: AgentConfigId;
  success: boolean;
}

export interface MachineAcpCapabilitiesRefreshRequest {
  type: 'machine/acp-capabilities-refresh';
  machineId: MachineId;
  workspaceId: WorkspaceId;
  configId: AgentConfigId;
  /**
   * Start the agent even when the persisted entry still matches the launch
   * inputs. Reserved for requests a user or a setup workflow made on purpose
   * (Settings refresh, post-authentication verification, provider setup); the
   * default path answers from the cache when it can.
   */
  force?: boolean;
  /**
   * Switch the probe session to every advertised model and record each model's
   * own option list, reporting `reading-model-options` progress. Sent only to
   * daemons that advertise `acpModelOptionsRead`; the strict schema of older
   * daemons rejects the key.
   */
  readModelOptions?: true;
}

export interface MachineAcpCapabilitiesRefreshResponse {
  type: 'machine/acp-capabilities-refresh_response';
  machineId: MachineId;
  configId: AgentConfigId;
  cliType: AgentConfigCliType;
  agentType: string;
  success: boolean;
  modes?: Array<{
    id: string;
    name: string;
    description?: string;
  }>;
  models?: Array<{
    modelId: string;
    name?: string;
    description?: string;
  }>;
  /** Summary of config options discovered (for display in toast). */
  configOptions?: Array<{
    id: string;
    name: string;
    category?: string;
    optionCount: number;
  }>;
  /** Complete persisted entry for immediate renderer convergence after the refresh RPC. */
  capability?: AcpCapabilityCacheEntry;
  /** Available slash commands and agent skills advertised by the agent. */
  availableCommands?: Array<{
    name: string;
    description?: string;
    kind?: 'command' | 'skill';
    inputHint?: string;
  }>;
  /** True when initialize succeeded but session creation requires login. */
  authRequired?: boolean;
  authMethods?: MachineAcpAuthMethodSummary[];
  error?: string;
}

export interface MachineAcpAuthMethodSummary extends AcpAuthMethodSummary {}

export type MachineAcpAuthenticationFormField =
  | {
      id: string;
      type: 'text';
      label: string;
      description?: string;
      placeholder?: string;
      required: boolean;
      defaultValue?: string;
    }
  | {
      id: string;
      type: 'secret';
      label: string;
      description?: string;
      placeholder?: string;
      required: boolean;
    }
  | {
      id: string;
      type: 'select';
      label: string;
      description?: string;
      required: boolean;
      options: Array<{ value: string; label: string }>;
      defaultValue?: string;
    };

export interface MachineAcpAuthenticationForm {
  title?: string;
  description?: string;
  fields: MachineAcpAuthenticationFormField[];
}

type MachineAcpAuthenticateRequestBase = {
  type: 'machine/acp-authenticate';
  machineId: MachineId;
  workspaceId: WorkspaceId;
  requestId: string;
};

export type MachineAcpAuthenticateRequest = MachineAcpAuthenticateRequestBase &
  (
    | {
        action: 'start';
        /** Daemon-authoritative persisted Provider config. No launch fields cross RPC. */
        configId: AgentConfigId;
        /**
         * Sign-in method the reader picked from the agent's advertised list.
         * The daemon still validates it against what the agent advertises now,
         * and falls back to its own picker when the cached list is stale.
         */
        methodId?: string;
      }
    | {
        action: 'cancel';
        /** Authentication request whose frozen daemon-side target is cancelled. */
        authenticationRequestId: string;
      }
    | {
        action: 'submit-code';
        /** Target login request for a one-time browser authorization code. */
        authenticationRequestId: string;
        /** One-time provider input; never log or copy it into durable Lody product state. */
        authorizationCode: string;
      }
    | {
        action: 'submit-input';
        /** Authentication request whose frozen daemon-side target owns the interaction. */
        authenticationRequestId: string;
        /** Target interaction when replying to a method picker, URL consent, or form. */
        interactionId: string;
        /** Ephemeral interaction payload. It is encrypted by remote Machine RPC. */
        authenticationInput: string;
      }
  );

export interface MachineAcpAuthenticateResponse {
  type: 'machine/acp-authenticate_response';
  machineId: MachineId;
  requestId: string;
  agentType: string;
  success: boolean;
  /**
   * `method-required` means the agent advertises several sign-in methods and
   * the user must pick one; the request is then repeated with `methodId`.
   */
  disposition:
    | 'authenticated'
    | 'cancelled'
    | 'not-running'
    | 'input-accepted'
    | 'method-required'
    | 'error';
  /** Present when a post-login capability refresh was requested. */
  capabilitiesRefreshed?: boolean;
  /** A successful login command can still leave the runtime requiring auth. */
  authRequired?: boolean;
  authMethods?: MachineAcpAuthMethodSummary[];
  error?: string;
}

export interface MachineAcpAuthenticationProgressMessage {
  type: 'machine/acp-authentication-progress';
  machineId: MachineId;
  requestId: string;
  agentType: string;
  status:
    | 'starting'
    | 'auth-methods'
    | 'authorization'
    | 'input-required'
    | 'runtime-download'
    | 'output'
    | 'authenticated'
    | 'cancelled'
    | 'error';
  authMethods?: MachineAcpAuthMethodSummary[];
  /** Opaque id echoed by submit-input. */
  interactionId?: string;
  message?: string;
  form?: MachineAcpAuthenticationForm;
  authorizationUrl?: string;
  /** Device user code entered on the provider's authorization page. */
  userCode?: string;
  /** The provider may return a code that must be submitted back to the CLI. */
  acceptsAuthorizationCode?: boolean;
  /** Ephemeral target-machine key used only to encrypt the one-time browser code. */
  authorizationCodePublicKey?: RpcSecretPublicKeyV2;
  /** Ephemeral target-machine key for generic authentication interaction input. */
  authenticationInputPublicKey?: RpcSecretPublicKeyV2;
  /** URL-mode ACP elicitation requires an explicit user action before navigation. */
  requiresAuthorizationConsent?: boolean;
  expiresInSeconds?: number;
  stream?: 'stdout' | 'stderr';
  output?: string;
  error?: string;
  /** Managed runtime installed before the login process can spawn. */
  runtimeName?: string;
  runtimePhase?: 'downloading' | 'verifying' | 'extracting' | 'publishing' | 'complete';
  runtimePercent?: number;
}

/**
 * Check a registry binary or managed builtin runtime on the machine. The same
 * response also reports host incompatibility before a download starts.
 */
export interface MachineAcpBinaryStatusRequest {
  type: 'machine/acp-binary-status';
  machineId: MachineId;
  workspaceId: WorkspaceId;
  agentType: string;
  /** Opt in only on machines advertising managedRuntimeUpdates. */
  includeRuntimeUpdate?: true;
}

export interface MachineAcpBinaryStatusResponse {
  type: 'machine/acp-binary-status_response';
  machineId: MachineId;
  agentType: string;
  success: boolean;
  status:
    | 'installed'
    | 'not-applicable'
    | 'not-installed'
    | 'unsupported-platform'
    | 'incompatible-host'
    | 'error';
  command?: string;
  platformArch?: string;
  installPath?: string;
  /** Launchable version when installed, otherwise the pin for a missing runtime. */
  version?: string;
  /** Only present when this host can install a missing or replacement runtime. */
  runtimeUpdate?: {
    targetVersion: string;
    phase: 'available' | 'downloading' | 'verifying' | 'extracting' | 'publishing' | 'failed';
    percent?: number;
  };
  current?: string;
  required?: string;
  error?: string;
}

/**
 * Install a registry binary or managed builtin runtime on the target machine.
 * Only a successful response unlocks the capability probe and save flow.
 */
export interface MachineAcpBinaryInstallRequest {
  type: 'machine/acp-binary-install';
  machineId: MachineId;
  workspaceId: WorkspaceId;
  agentType: string;
}

export interface MachineAcpBinaryInstallResponse {
  type: 'machine/acp-binary-install_response';
  machineId: MachineId;
  agentType: string;
  success: boolean;
  command?: string;
  installPath?: string;
  version?: string;
  error?: string;
}

export type MachineAcpBinaryProgressStatus =
  | 'checking'
  | 'not-installed'
  | 'downloading'
  | 'verifying'
  | 'extracting'
  | 'publishing'
  | 'installed'
  | 'unsupported-platform'
  | 'incompatible-host'
  | 'error'
  /** Not a binary phase: a forced refresh is reading one model's options. */
  | 'reading-model-options';

export interface MachineAcpBinaryProgressMessage {
  type: 'machine/acp-binary-progress';
  machineId: MachineId;
  agentType: string;
  status: MachineAcpBinaryProgressStatus;
  downloadedBytes?: number;
  totalBytes?: number;
  percent?: number;
  platformArch?: string;
  version?: string;
  current?: string;
  required?: string;
  command?: string;
  error?: string;
  /**
   * `reading-model-options` only: the config being refreshed and the model
   * whose options are being read, `modelIndex` of `modelCount` (1-based).
   */
  configId?: string;
  modelId?: string;
  modelName?: string;
  modelIndex?: number;
  modelCount?: number;
}

/**
 * Ask the machine to upload its recent CLI logs (today + yesterday) together
 * with the user's bug description to the Lody backend. The machine responds
 * with the created bug-report id on success.
 */
export interface MachineBugReportRequest {
  type: 'machine/bug-report';
  machineId: MachineId;
  workspaceId: WorkspaceId;
  description: string;
  /**
   * Claimed requester id, used only for the CLI-side machine-access pre-check.
   * The authoritative reporter identity comes from `requestToken`, which the
   * backend verifies before accepting the upload.
   */
  reporterUserId: string;
  /** Signed requester proof minted by the backend for this workspace+machine. */
  requestToken: string;
  /**
   * The reporter's client log, merged into the uploaded logs. Sent only to a
   * machine advertising `bugReportClientLog`.
   */
  clientLog?: BugReportClientLog;
}

export interface MachineBugReportResponse {
  type: 'machine/bug-report_response';
  machineId: MachineId;
  success: boolean;
  bugReportId?: string;
  error?: string;
}

export interface SessionImageUploadRequest {
  type: 'session/image-upload';
  machineId: MachineId;
  sessionId: SessionId;
  workspaceId?: WorkspaceId;
  paths: string[];
}

export interface SessionImageUploadResponse {
  type: 'session/image-upload_response';
  sessionId: SessionId;
  workspaceId?: WorkspaceId;
  success: boolean;
  error?: string;
  message?: string;
  historyEntryId?: string;
  attachedTo?: 'active_turn' | 'new_entry';
  content?: SessionImageGroupContent;
  images?: Array<
    SessionImagePayload & {
      downloadUrl: string;
    }
  >;
}

export interface SessionFileUploadRequest {
  type: 'session/file-upload';
  machineId: MachineId;
  sessionId: SessionId;
  workspaceId?: WorkspaceId;
  paths: string[];
}

export interface SessionFileUploadResponse {
  type: 'session/file-upload_response';
  sessionId: SessionId;
  workspaceId?: WorkspaceId;
  success: boolean;
  error?: string;
  message?: string;
  historyEntryId?: string;
  attachedTo?: 'active_turn' | 'new_entry';
  /** The file blocks that were uploaded and appended to the session history. */
  files?: Array<
    SessionFilePayload & {
      downloadUrl: string;
    }
  >;
}

/**
 * Desktop local-transport file handoff (Electron -> local CLI).
 *
 * When the desktop app sends files to a session whose runtime is on the same
 * machine, it hands the bytes to the local CLI via local control. The CLI copies
 * each file into a local blob store and returns `file` blocks with
 * `transport: 'local'` + its own `machineId`. The composer then attaches those
 * blocks to the outgoing message (the CLI does NOT append history itself), and
 * the CLI backfills the bytes to the relay store in the background, flipping the
 * block to `transport: 'r2'` on success.
 *
 * Mirrors `SessionFileUploadRequest`; the only difference is the message type.
 */
export type SessionImagePrepareLocalRequest = import('zod').infer<
  typeof import('./message-schemas').SessionImagePrepareLocalRequestSchema
>;
export type SessionImagePrepareLocalResponse = import('zod').infer<
  typeof import('./message-schemas').SessionImagePrepareLocalResponseSchema
>;
export type SessionImageResolveLocalRequest = import('zod').infer<
  typeof import('./message-schemas').SessionImageResolveLocalRequestSchema
>;
export type SessionImageResolveLocalResponse = import('zod').infer<
  typeof import('./message-schemas').SessionImageResolveLocalResponseSchema
>;
export type TodayAssetStoreLocalRequest = import('zod').infer<
  typeof import('./message-schemas').TodayAssetStoreLocalRequestSchema
>;
export type TodayAssetStoreLocalResponse = import('zod').infer<
  typeof import('./message-schemas').TodayAssetStoreLocalResponseSchema
>;
export type TodayAssetResolveLocalRequest = import('zod').infer<
  typeof import('./message-schemas').TodayAssetResolveLocalRequestSchema
>;
export type TodayAssetResolveLocalResponse = import('zod').infer<
  typeof import('./message-schemas').TodayAssetResolveLocalResponseSchema
>;

export type SessionAttachmentPrepareRequest = {
  type: 'session/attachment-prepare';
  machineId: MachineId;
  workspaceId: WorkspaceId;
  sessionId: SessionId;
  path: string;
  kind: 'file' | 'image';
  fileName: string;
  mimeType: string;
};
export type SessionAttachmentPrepareResponse = {
  type: 'session/attachment-prepare_response';
  sessionId: SessionId;
  success: boolean;
  error?: string;
  attachment?: import('./ai').SessionLocalAttachment;
};

export interface SessionFileSendLocalRequest {
  type: 'session/file-send-local';
  machineId: MachineId;
  sessionId: SessionId;
  workspaceId?: WorkspaceId;
  paths: string[];
}

export interface SessionFileSendLocalResponse {
  type: 'session/file-send-local_response';
  sessionId: SessionId;
  workspaceId?: WorkspaceId;
  success: boolean;
  error?: string;
  message?: string;
  /**
   * `file` blocks the local CLI stored for the caller, with `transport: 'local'`
   * and the runtime's `machineId`. No `downloadUrl` (bytes are not yet in the
   * relay store); the composer attaches these to the outgoing message.
   */
  files?: SessionFilePayload[];
}

/**
 * Local renderer bridge for history owned by a machine-side backend such as
 * Roost. The payload is deliberately storage-neutral: the CLI resolves the
 * selected SessionBackend and the renderer never receives physical segments.
 */
export interface SessionHistoryReadRequest {
  type: 'session/history-read';
  machineId: MachineId;
  workspaceId: WorkspaceId;
  sessionId: SessionId;
  query: SessionHistoryReadQuery;
}

/** Bounded logical reads over the owner session's active history branch. */
export type SessionHistoryReadQuery =
  | SessionHistoryInspectionQuery
  | { readonly kind: 'inputAcceptance'; readonly entry: unknown }
  | { readonly kind: 'count'; readonly withCheckpoint?: true }
  | { readonly kind: 'readAt'; readonly position: number }
  | { readonly kind: 'readTurn'; readonly turnId: string; readonly atCheckpoint?: string }
  | {
      readonly kind: 'readTurns';
      readonly turnIds: readonly string[];
      readonly atCheckpoint?: string;
    }
  | {
      readonly kind: 'readRange';
      readonly from: number;
      readonly to: number;
      readonly atCheckpoint?: string;
    }
  | {
      readonly kind: 'readDirectory';
      readonly from: number;
      readonly to: number;
      readonly atCheckpoint?: string;
    }
  | {
      readonly kind: 'readQuery';
      readonly from: number;
      readonly to: number;
      readonly transcriptVisibility?: boolean;
      readonly atCheckpoint?: string;
    }
  | {
      readonly kind: 'readLatestPage';
      readonly limit: number;
      readonly withCheckpoint?: boolean;
      readonly cursorAddressed?: true;
    }
  | {
      readonly kind: 'readOlderPage';
      readonly cursor: string;
      readonly limit: number;
      readonly withCheckpoint?: boolean;
      readonly cursorAddressed?: true;
    }
  | { readonly kind: 'readOldestPage'; readonly limit: number; readonly withCheckpoint?: boolean }
  | {
      readonly kind: 'readNewerPage';
      readonly cursor: string;
      readonly limit: number;
      readonly withCheckpoint?: boolean;
    }
  | {
      readonly kind: 'readChanges';
      readonly checkpoint: string;
      readonly includeBodiesFrom?: number;
      readonly includeBodies?: boolean;
      readonly latestLimit?: number;
      readonly withPatches?: true;
    }
  | { readonly kind: 'readAll' }
  | { readonly kind: 'readTurnOutput'; readonly userTurnId: string };

/** Coherent owner queries negotiated by sessionHistoryInspection v2. */
export type SessionHistoryInspectionQuery =
  | { readonly kind: 'readMetadata' }
  | { readonly kind: 'readLatestGoal' }
  | { readonly kind: 'readTranscript'; readonly limit?: number; readonly reverse?: boolean }
  | {
      readonly kind: 'readQuerySnapshot';
      readonly from?: number;
      readonly to?: number;
      readonly transcriptVisibility?: boolean;
    }
  | {
      readonly kind: 'readSelection';
      readonly positions: readonly number[];
      readonly token: string;
      readonly transcriptVisibility?: boolean;
    }
  | { readonly kind: 'readReplayPrompt'; readonly excludeTurnId?: string };

/** Complete logical changes since one owner-issued durable observation. */
export type SessionHistoryChanges =
  | {
      readonly state: 'ready';
      readonly checkpoint: string;
      readonly from?: number;
      readonly structure?: true;
      readonly ids: readonly string[];
      readonly removedIds?: readonly string[];
      readonly patches?: {
        readonly baseCheckpoint: string;
        readonly turns: readonly {
          readonly turnId: string;
          readonly operations: readonly SessionHistoryContentPatch[];
        }[];
      };
      readonly bodies?: {
        readonly changed: readonly SessionHistoryInput[];
        readonly from?: number;
        readonly suffix?: readonly SessionHistoryInput[];
        readonly latestPage?: import('./session-data/types').SessionHistoryDirectoryPage;
        readonly latestTurns?: readonly SessionHistoryInput[];
      };
    }
  | { readonly state: 'reset'; readonly checkpoint: string };

export interface SessionHistoryReadResponse {
  type: 'session/history-read_response';
  retryReason?: 'superseded';
  sessionId: SessionId;
  success: boolean;
  result?: unknown;
  /** One locally durable observation, including the bounded page's bodies. */
  historyRevision?: number;
  historyCount?: number;
  historyChange?: SessionHistoryChange | null;
  pageTurns?: readonly SessionHistoryInput[];
  error?: string;
}

export type SessionHistorySubscription = {
  readonly id: string;
} & (
  | {
      readonly action: 'open';
      readonly checkpoint?: string;
      readonly includeBodiesFrom?: number;
      readonly includeBodies?: boolean;
      readonly latestLimit?: number;
      readonly withPatches?: true;
    }
  | { readonly action: 'close' }
);

export interface SessionHistoryPublication {
  readonly checkpoint: string;
  readonly revision: number;
  readonly delta?: {
    readonly baseCheckpoint: string;
    readonly includeBodiesFrom?: number;
    readonly includeBodies?: boolean;
    readonly latestLimit?: number;
    readonly withPatches?: true;
    readonly response: SessionHistoryReadResponse;
  };
}

export interface SessionHistorySubscriptionRequest {
  readonly type: 'session/history-subscription';
  readonly workspaceId: WorkspaceId;
  readonly machineId: MachineId;
  readonly sessionId: SessionId;
  readonly subscription: SessionHistorySubscription;
}

export type SessionHistorySubscriptionResponse = {
  readonly type: 'session/history-subscription_response';
  readonly sessionId: SessionId;
  readonly subscriptionId: string;
} & (
  | { readonly event: 'publication'; readonly publication: SessionHistoryPublication }
  | { readonly event: 'closed'; readonly error?: string }
);

export type SessionHistoryWriteOperation =
  | 'accept_input'
  | 'accept_input_and_dispatch'
  | 'append'
  | 'replace'
  | 'respond_permission'
  | 'apply_action'
  | 'replace_editable_tail'
  | 'apply_import'
  | 'copy_history';

export interface SessionHistoryWriteRequest {
  type: 'session/history-write';
  machineId: MachineId;
  workspaceId: WorkspaceId;
  sessionId: SessionId;
  operation: SessionHistoryWriteOperation;
  payload: unknown;
}

export interface SessionHistoryWriteResponse {
  type: 'session/history-write_response';
  sessionId: SessionId;
  operation: SessionHistoryWriteOperation;
  success: boolean;
  result?: unknown;
  historyRevision?: number;
  historyCount?: number;
  historyChange?: SessionHistoryChange | null;
  error?: string;
}

export type DshProvidersRequest = { type: 'machine/dsh-providers'; machineId: MachineId };
export type DshProvidersResponse = {
  type: 'machine/dsh-providers_response';
  providers: Array<{ id: string; name: string }>;
};

export type LocalSessionControlRequest =
  | DshProvidersRequest
  | SessionCreateRequest
  | SessionChatRequest
  | SessionCancelRequest
  | SessionSteerRequest
  | MachineStatusRequest
  | MachinePingRequest
  | MachineRestartRequest
  | MachineUpgradeRequest
  | MachineProviderRateLimitsRefreshRequest
  | MachineAcpCapabilitiesRefreshRequest
  | MachineAcpAuthenticateRequest
  | MachineAcpBinaryStatusRequest
  | MachineAcpBinaryInstallRequest
  | SessionImageUploadRequest
  | SessionFileUploadRequest
  | SessionFileSendLocalRequest
  | SessionImagePrepareLocalRequest
  | SessionImageResolveLocalRequest
  | TodayAssetStoreLocalRequest
  | TodayAssetResolveLocalRequest
  | SessionAttachmentPrepareRequest
  | SessionHistoryReadRequest
  | SessionHistorySubscriptionRequest
  | SessionHistoryWriteRequest
  | PreviewCandidateReportRequest
  | SessionPreviewCreateRequest
  | SessionPreviewRevokeRequest
  | SessionPreviewStatusRequest
  | SessionBotDiagnosticsRequest
  | SessionBotTriggersRequest
  | SessionBotInboxRequest
  | SessionBotQuestionRequest;

export type SessionBotRequestsResponse = {
  type: 'session/bot-requests_response';
  sessionId: SessionId;
  ok: boolean;
  error?: string;
  requestId?: string;
  /** Stable refusal reason for localized copy; `error` stays diagnostic. */
  code?: import('./bot-requests').BotCollabActionErrorCode;
  status?: import('./bot-requests').BotCollabRequestStatus;
  /** Private owner-only draft text fetched on demand for `read_draft`; never published to shared Flock until owner sends. */
  draftReplyText?: string;
  /** The draft is longer than one reply can carry, so it can only be sent unchanged. */
  draftTruncated?: boolean;
};

export type SessionBotInboxRequest = {
  type: 'session/bot-inbox';
  machineId: MachineId;
  workspaceId: WorkspaceId;
  sessionId: SessionId;
  action: import('./bot-inbox').BotInboxHumanActionRequest;
};

export type SessionBotInboxResponse = {
  type: 'session/bot-inbox_response';
  sessionId: SessionId;
  ok: boolean;
  error?: string;
  cardId?: string;
  card?: import('./bot-inbox').BotInboxCardDoc;
};

export type SessionBotQuestionRequest = {
  type: 'session/bot-question';
  machineId: MachineId;
  workspaceId: WorkspaceId;
  sessionId: SessionId;
  action: import('./bot-question').BotQuestionHumanAction;
};

export type SessionBotQuestionResponse = {
  type: 'session/bot-question_response';
  sessionId: SessionId;
  ok: boolean;
  error?: string;
  questionId?: string;
  question?: import('./bot-question').BotQuestionDoc;
};

type SessionBotTriggersRequest = {
  type: 'session/bot-triggers';
  machineId: MachineId;
  workspaceId: WorkspaceId;
  sessionId: SessionId;
  action: import('./bot-triggers').BotTriggerAction;
};

export type SessionBotTriggersResponse = {
  type: 'session/bot-triggers_response';
  sessionId: SessionId;
  ok: boolean;
  error?: string;
  triggerId?: string;
  connectionId?: string;
  matchedCount?: number;
  remoteBotName?: string;
  remoteBotId?: string;
  connectors?: import('./bot-triggers').BotConnectorStatusSummary;
  /** Daemon-published manifests of installed connector plugins (including channel UI schemas). */
  pluginManifests?: import('./bot-connectors').ConnectorPluginManifest[];
  /** Local SQLite poll timestamps keyed by triggerId, returned on demand without writing heartbeats to Workspace Flock. */
  lastCheckAtByTriggerId?: Record<string, number>;
  /** Authoritative snapshot of triggers owned by the local daemon for this Bot. */
  triggers?: import('./bot-triggers').BotTriggerDoc[];
  /** Non-sensitive snapshot of connections owned by the local daemon for this Bot. */
  connections?: import('./bot-connectors').BotConnectionDoc[];
  /** Live local runtime state for each persistent Connection (e.g. Feishu WebSocket state). */
  connectionRuntimeById?: Record<string, import('./bot-connectors').BotConnectionRuntimeStatus>;
  /** Pending owner pairing requests (codes withheld; owner enters code received in external IM). */
  pendingPairings?: import('./bot-connectors').BotConnectionPendingPairing[];
  /** Active persistent Channel conversations managed by this Bot. */
  channelContexts?: import('./bot-connectors').BotChannelContextSummary[];
  /** Discovered external group chats for per-group member authorization toggles. */
  knownGroups?: import('./bot-connectors').BotConnectionGroupSummary[];
};

type SessionBotDiagnosticsRequest = {
  type: 'session/bot-diagnostics';
  machineId: MachineId;
  workspaceId: WorkspaceId;
  sessionId: SessionId;
};

export type BotDiagnosticsCursorEntry = {
  targetSessionId: string;
  latestUserMsgId?: string;
  lastMessageAt: number;
  statusSignature: string;
  prSignature: string;
  updatedAt: number;
};

export type BotDiagnosticsOperationEntry = {
  operationId: string;
  kind: string;
  state: 'active' | 'finished';
  createdAt: string;
  finishedAt?: string;
  targets: Array<{
    sessionId?: string;
    status: string;
  }>;
};

export type BotDiagnosticsWaitEntry = {
  id: string;
  reason?: string;
  program?: string;
  state: string;
  checks: number;
  consecutiveErrors: number;
  lastError?: string;
  nextCheckAt: number;
  expiresAt?: number;
  reads?: string[];
  continuation?: {
    state: string;
    reason?: string;
  };
};

export type SessionBotDiagnosticsResponse = {
  type: 'session/bot-diagnostics_response';
  sessionId: SessionId;
  observedAt: number;
  cursors: BotDiagnosticsCursorEntry[];
  lastTurnDelta?: {
    userTurnId: string;
    deltaText: string;
    updatedAt: number;
  };
  operations: BotDiagnosticsOperationEntry[];
  waits: BotDiagnosticsWaitEntry[];
};

export type LocalSessionControlResponse =
  | DshProvidersResponse
  | SessionCreateAck
  | SessionCreateResponse
  | SessionChatAck
  | SessionChatResponse
  | SessionCancelResponse
  | SessionSteerResponse
  | SessionGoalResponse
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
  | MachineAcpBinaryProgressMessage
  | SessionImageUploadResponse
  | SessionFileUploadResponse
  | SessionFileSendLocalResponse
  | SessionImagePrepareLocalResponse
  | SessionImageResolveLocalResponse
  | TodayAssetStoreLocalResponse
  | TodayAssetResolveLocalResponse
  | SessionAttachmentPrepareResponse
  | SessionHistoryReadResponse
  | SessionHistorySubscriptionResponse
  | SessionHistoryWriteResponse
  | PreviewCandidateReportResponse
  | SessionPreviewCreateResponse
  | SessionPreviewRevokeResponse
  | SessionPreviewStatusResponse
  | SessionBotDiagnosticsResponse
  | SessionBotTriggersResponse
  | SessionBotInboxResponse
  | SessionBotQuestionResponse;

export type LocalProjectFileListResult = {
  paths: string[];
  truncated: boolean;
};

export type LocalProjectFileSearchResult = {
  /** Best matches first, at most the requested limit. */
  paths: string[];
  /** The host's file index hit its size cap, so a match may be missing. */
  truncated: boolean;
};

export type LocalProjectFileReadResult = {
  path: string;
  /**
   * File contents. Interpretation depends on `encoding`:
   * - absent (the back-compatible default) or `'utf8'`: `content` is the
   *   UTF-8-decoded text of the file.
   * - `'base64'`: `content` is the base64-encoded raw bytes of a binary file
   *   (e.g. an image). JSON/Streams transport cannot carry raw bytes, so binary
   *   reads are base64-encoded.
   *
   * IMPORTANT (forward/backward compat): producers MUST omit `encoding` for
   * text reads and only set it to `'base64'`. Older clients validate this
   * payload with a `.strict()` schema that rejects unknown keys, so a newer CLI
   * that emitted `encoding: 'utf8'` on text reads would break every text read
   * for an older bundle under version skew. Omitting it keeps the text wire
   * format identical to the legacy format.
   */
  content: string;
  truncated: boolean;
  encoding?: 'utf8' | 'base64';
};

export type LocalProjectDirectoryEntry = {
  name: string;
  type: 'file' | 'directory';
};

export type LocalProjectDirectoryListResult = {
  entries: LocalProjectDirectoryEntry[];
  truncated: boolean;
};

export type LocalProjectBrowseRootsResult = {
  platform: 'darwin' | 'linux' | 'win32';
  pathSeparator: '/' | '\\';
  homeDir: string;
  drives?: string[];
};

export type LocalProjectBrowseDirectoryEntry = {
  name: string;
  absolutePath: string;
  isSymlink: boolean;
  hidden: boolean;
  hints?: {
    git?: boolean;
  };
  registeredProjectId?: LocalProjectId;
  error?: 'unreadable';
};

export type LocalProjectBrowseDirectoryResult = {
  path: string;
  parentPath: string | null;
  entries: LocalProjectBrowseDirectoryEntry[];
  truncated: boolean;
  nextCursor?: string;
};

export type LocalProjectCheckoutBranchResult =
  | { success: true; currentBranch: string }
  | { success: false; error: string };

export type LocalProjectHistorySyncSummary = {
  listed: number;
  imported: number;
  refreshed: number;
  skipped: number;
  conflicted: number;
  failed: number;
  failures: Array<{
    acpSessionId: string;
    message: string;
  }>;
};

export type LocalProjectHistoryCatalogResult = {
  listed: number;
  lastListedAt: number;
  sessions: LocalProjectHistoryCatalogItem[];
};

export type LocalProjectHistoryImportResult = {
  summary: LocalProjectHistorySyncSummary;
  catalog: LocalProjectHistoryCatalogResult;
};

export type LocalProjectHistoryConflictResolveResult = {
  sessionId: SessionId;
  acpSessionId: string;
  status: 'resolved';
  catalog: LocalProjectHistoryCatalogResult;
};

export type LocalProjectSummary = {
  localProjectId: LocalProjectId;
  name: string;
  rootPath: string;
};

export type LocalProjectWorkspaceSummary = {
  workspaceId: WorkspaceId;
  workspaceName: string;
  projects: LocalProjectSummary[];
};

export type LocalProjectWorktreeCleanupItem = {
  sessionId: SessionId;
  title: string;
  path: string;
};

export type LocalProjectWorktreeCleanupPreflightResult = {
  clean: LocalProjectWorktreeCleanupItem[];
  dirty: LocalProjectWorktreeCleanupItem[];
  failed: Array<LocalProjectWorktreeCleanupItem & { message: string }>;
};

export type LocalProjectWorktreeCleanupResult = {
  completedAt: number;
  deleted: LocalProjectWorktreeCleanupItem[];
  skippedDirty: LocalProjectWorktreeCleanupItem[];
  failed: Array<LocalProjectWorktreeCleanupItem & { message: string }>;
};

export type LocalProjectControlRequest =
  | {
      type: 'local-project/add';
      machineId: MachineId;
      rootPath: string;
      /** Omitted: a registered project keeps its name, a new one takes its folder's. */
      name?: string;
      workspace?: string;
      allWorkspaces?: boolean;
    }
  | {
      type: 'local-project/prepare-add';
      machineId: MachineId;
      workspaceId: WorkspaceId;
      rootPath: string;
      inspect?: boolean;
    }
  | {
      type: 'local-project/list-roots';
      machineId: MachineId;
    }
  | {
      type: 'local-project/browse-dir';
      machineId: MachineId;
      workspaceId?: WorkspaceId;
      absolutePath?: string;
      showHidden?: boolean;
      limit?: number;
      cursor?: string;
    }
  | {
      type: 'local-project/create-directory';
      machineId: MachineId;
      workspaceId: WorkspaceId;
      parentPath: string;
      name: string;
    }
  | {
      type: 'local-project/delete';
      machineId: MachineId;
      workspaceId: WorkspaceId;
      localProjectId: LocalProjectId;
    }
  | {
      type: 'local-project/rename';
      machineId: MachineId;
      workspaceId: WorkspaceId;
      localProjectId: LocalProjectId;
      name: string;
    }
  | {
      type: 'local-project/removal-preflight';
      machineId: MachineId;
      workspaceId: WorkspaceId;
      localProjectId: LocalProjectId;
      requestedByUserId?: string;
    }
  | {
      type: 'local-project/list';
      machineId: MachineId;
    }
  | {
      type: 'local-project/git-state';
      machineId: MachineId;
      workspaceId: WorkspaceId;
      localProjectId: LocalProjectId;
    }
  | {
      type: 'local-project/list-branches';
      machineId: MachineId;
      workspaceId: WorkspaceId;
      localProjectId: LocalProjectId;
      query?: string;
      limit?: number;
      cursor?: string;
      requestedByUserId?: string;
    }
  | {
      type: 'local-project/list-files';
      machineId: MachineId;
      workspaceId: WorkspaceId;
      localProjectId: LocalProjectId;
      maxFiles?: number;
      requestedByUserId?: string;
    }
  | {
      /**
       * Host-side path search: the machine matches `query` against its own
       * file list and returns only the best `limit` paths, so a client never
       * pulls the full list to filter it. Older daemons reject this type; the
       * client then falls back to `local-project/list-files`.
       */
      type: 'local-project/search-files';
      machineId: MachineId;
      workspaceId: WorkspaceId;
      localProjectId: LocalProjectId;
      query: string;
      limit?: number;
      requestedByUserId?: string;
    }
  | {
      type: 'local-project/list-dir';
      machineId: MachineId;
      workspaceId: WorkspaceId;
      localProjectId: LocalProjectId;
      relativePath: string;
      limit?: number;
      requestedByUserId?: string;
    }
  | {
      type: 'local-project/list-skills';
      machineId: MachineId;
      workspaceId: WorkspaceId;
      localProjectId: LocalProjectId;
      skillDirs: string[];
      knownFingerprint?: string;
      includeDisplayNames?: boolean;
      requestedByUserId?: string;
    }
  | {
      type: 'local-project/list-global-skills';
      magpieGatewayUrl?: string;
      machineId: MachineId;
      workspaceId: WorkspaceId;
      knownFingerprint?: string;
      includeDisplayNames?: boolean;
      requestedByUserId?: string;
    }
  | {
      type: 'local-project/read-file';
      machineId: MachineId;
      workspaceId: WorkspaceId;
      localProjectId: LocalProjectId;
      relativePath: string;
      maxBytes?: number;
      requestedByUserId?: string;
    }
  | {
      type: 'local-project/checkout-branch';
      machineId: MachineId;
      workspaceId: WorkspaceId;
      localProjectId: LocalProjectId;
      branchName: string;
    }
  | {
      type: 'local-project/get-worktree-setup';
      machineId: MachineId;
      workspaceId: WorkspaceId;
      localProjectId: LocalProjectId;
      requestedByUserId?: string;
    }
  | {
      type: 'local-project/set-worktree-setup';
      machineId: MachineId;
      workspaceId: WorkspaceId;
      localProjectId: LocalProjectId;
      config: WorktreeSetupScriptConfig;
      requestedByUserId?: string;
    }
  | {
      type: 'local-project/get-worktree-cleanup';
      machineId: MachineId;
      workspaceId: WorkspaceId;
      localProjectId: LocalProjectId;
      requestedByUserId?: string;
    }
  | {
      type: 'local-project/set-worktree-cleanup';
      machineId: MachineId;
      workspaceId: WorkspaceId;
      localProjectId: LocalProjectId;
      config: WorktreeCleanupScriptConfig;
      requestedByUserId?: string;
    }
  | {
      type: 'local-project/sync-history';
      machineId: MachineId;
      workspaceId: WorkspaceId;
      localProjectId: LocalProjectId;
      provider: LocalProjectHistoryProvider;
      requestedByUserId?: string;
    }
  | {
      type: 'local-project/import-history';
      machineId: MachineId;
      workspaceId: WorkspaceId;
      localProjectId: LocalProjectId;
      provider: LocalProjectHistoryProvider;
      acpSessionIds: string[];
      requestedByUserId?: string;
    }
  | {
      type: 'local-project/resolve-history-conflict';
      machineId: MachineId;
      workspaceId: WorkspaceId;
      localProjectId: LocalProjectId;
      provider: LocalProjectHistoryProvider;
      sessionId: SessionId;
      acpSessionId: string;
      requestedByUserId?: string;
    }
  | {
      type: 'worktree/list-files';
      machineId: MachineId;
      repoFullName: string;
      sessionId: SessionId;
      maxFiles?: number;
    }
  | {
      type: 'worktree/read-file';
      machineId: MachineId;
      repoFullName: string;
      sessionId: SessionId;
      relativePath: string;
      maxBytes?: number;
    };

export type LocalProjectControlErrorCode =
  | 'invalid_request'
  | 'machine_mismatch'
  | 'workspace_required'
  | 'workspace_not_found'
  | 'daemon_unavailable'
  /** Desktop only: **Run local agent** is off, so there is no local machine to address. */
  | 'local_agent_disabled'
  | 'access_denied'
  | 'local_project_not_found'
  | 'path_invalid'
  | 'already_exists'
  | 'execution_failed'
  | 'invalid_response';

type LocalProjectControlErrorResponse = {
  ok: false;
  type: LocalProjectControlRequest['type'];
  error: LocalProjectControlErrorCode;
  message: string;
  data?: unknown;
};

type LocalProjectControlOkResponse<TType extends LocalProjectControlRequest['type'], TResult> = {
  ok: true;
  type: TType;
  result: TResult;
};

export type LocalProjectControlResponse =
  | LocalProjectControlOkResponse<
      'local-project/add',
      {
        localProjectId: LocalProjectId;
        name: string;
        rootPath: string;
        workspaceIds: WorkspaceId[];
      }
    >
  | LocalProjectControlOkResponse<
      'local-project/prepare-add',
      {
        localProjectId: LocalProjectId;
        name: string;
        rootPath: string;
        alreadyRegistered: boolean;
        inspection?: ProjectLocalMemberProbe;
      }
    >
  | LocalProjectControlOkResponse<'local-project/list-roots', LocalProjectBrowseRootsResult>
  | LocalProjectControlOkResponse<'local-project/browse-dir', LocalProjectBrowseDirectoryResult>
  | LocalProjectControlOkResponse<'local-project/create-directory', { path: string }>
  | LocalProjectControlOkResponse<
      'local-project/delete',
      {
        localProjectId: LocalProjectId;
        name: string;
        rootPath: string;
        workspaceIds: WorkspaceId[];
      }
    >
  | LocalProjectControlOkResponse<
      'local-project/rename',
      {
        localProjectId: LocalProjectId;
        name: string;
        rootPath: string;
        workspaceIds: WorkspaceId[];
      }
    >
  | LocalProjectControlOkResponse<
      'local-project/removal-preflight',
      LocalProjectWorktreeCleanupPreflightResult
    >
  | LocalProjectControlOkResponse<
      'local-project/list',
      { workspaces: LocalProjectWorkspaceSummary[] }
    >
  | LocalProjectControlOkResponse<'local-project/git-state', LocalProjectGitState>
  | LocalProjectControlOkResponse<'local-project/list-branches', LocalProjectBranchListResult>
  | LocalProjectControlOkResponse<'local-project/list-files', LocalProjectFileListResult>
  | LocalProjectControlOkResponse<'local-project/search-files', LocalProjectFileSearchResult>
  | LocalProjectControlOkResponse<'local-project/list-dir', LocalProjectDirectoryListResult>
  | LocalProjectControlOkResponse<'local-project/list-skills', ProjectSkillsResult>
  | LocalProjectControlOkResponse<'local-project/list-global-skills', ProjectSkillsResult>
  | LocalProjectControlOkResponse<'local-project/read-file', LocalProjectFileReadResult | null>
  | LocalProjectControlOkResponse<'local-project/checkout-branch', LocalProjectCheckoutBranchResult>
  | LocalProjectControlOkResponse<
      'local-project/get-worktree-setup',
      WorktreeSetupScriptConfig | null
    >
  | LocalProjectControlOkResponse<'local-project/set-worktree-setup', WorktreeSetupScriptConfig>
  | LocalProjectControlOkResponse<
      'local-project/get-worktree-cleanup',
      WorktreeCleanupScriptConfig | null
    >
  | LocalProjectControlOkResponse<'local-project/set-worktree-cleanup', WorktreeCleanupScriptConfig>
  | LocalProjectControlOkResponse<'local-project/sync-history', LocalProjectHistoryCatalogResult>
  | LocalProjectControlOkResponse<'local-project/import-history', LocalProjectHistoryImportResult>
  | LocalProjectControlOkResponse<
      'local-project/resolve-history-conflict',
      LocalProjectHistoryConflictResolveResult
    >
  | LocalProjectControlOkResponse<'worktree/list-files', LocalProjectFileListResult>
  | LocalProjectControlOkResponse<'worktree/read-file', LocalProjectFileReadResult | null>
  | LocalProjectControlErrorResponse;

export type ClientToServer =
  | SessionCreateRequest
  | SessionChatRequest
  | SessionCancelRequest
  | PermissionResponseMessage
  | MachineStatusRequest
  | MachinePingRequest
  | MachineRestartRequest
  | MachineUpgradeRequest
  | MachineProviderRateLimitsRefreshRequest
  | MachineAcpCapabilitiesRefreshRequest
  | MachineAcpAuthenticateRequest
  | MachineAcpBinaryStatusRequest
  | MachineAcpBinaryInstallRequest;

export type ServerToClient =
  | SessionCreateResponse
  | SessionCreateAck
  | SessionChatResponse
  | SessionChatAck
  | SessionCancelResponse
  | PermissionRequestMessage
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

export type MachineToServer =
  | PermissionRequestMessage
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

export type ServerToMachine =
  | SessionCreateRequest
  | SessionChatRequest
  | SessionCancelRequest
  | PermissionResponseMessage
  | MachineStatusRequest
  | MachinePingRequest
  | MachineRestartRequest
  | MachineUpgradeRequest
  | MachineProviderRateLimitsRefreshRequest
  | MachineAcpCapabilitiesRefreshRequest
  | MachineAcpAuthenticateRequest
  | MachineAcpBinaryStatusRequest
  | MachineAcpBinaryInstallRequest;

export type ServerReceiveMessage = ClientToServer | MachineToServer;
export type ServerSendMessage = ServerToClient | ServerToMachine;

export type WebSocketMessage = ServerReceiveMessage | ServerSendMessage;
