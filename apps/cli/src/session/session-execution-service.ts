import { machineTurnInterruptionReason, reserveMachineTurn } from './machine-turn-admission';
import { projectCompactIdleInputConfig } from '@/automations/compact-idle-boundary';
import { getAcpRuntimeConfigPatchFromOptions } from '@/lib/acp/runtime-config';
import {
  InFlightDedupe,
  isBotSession,
  isMissingHistoryUserTurn,
  mergeThreadRootsScalar,
  readSessionBotContextKind,
  readSessionBotId,
  resolveProjectFromSessionMeta,
  verifyWorkspaceBotOwnership,
  type MemoryBinding,
} from '@lody/shared';
import {
  assertBotSessionExecutionAccess,
  readWorkspaceBotByIdFromRepo,
  readWorkspaceBotForSession,
  resolveBotSessionBootstrap,
  resolveEffectiveTurnMemoryBinding,
  type BotConnectedChannelsReader,
  type MemoryBootstrapReader,
} from '@/bot/bot-catalog';
import { verifyAutomationWorktreeHeads } from './automation-worktree';
import {
  providerBindingFingerprint,
  supportsNativeCompact,
  type AutomationObservationSink,
  type SessionAutomationObservation,
} from './automation-observations';
import { daemonLossObserver, createDaemonLossTasks } from '@/lib/e2ee/client-loss-observer';
import type { EncryptedAgentExecution } from '@/lib/e2ee/agent-execution';
import { MAX_DERIVED_TURNS_PER_ORIGIN } from '@/lib/e2ee/derivation-limits';
import type { RealtimeStartPermit } from '@/lib/e2ee/realtime-journal';
import {
  awaitNativeWorkSettlementLegacy,
  publishTurnCompletionLegacy,
} from './turn-completion-legacy';
import type { NativeWorkWatch } from './turn-completion';
import { resolveProjectFileRoots } from './worktree/project-member-access';
import type { LodyRateLimitsCapability } from 'acp-extension-core';
import { queryLocalAcpRateLimits, AcpQuotaCleanupError } from '@/agent/acp-runner';
import type { SubmissionOutcome } from '@lody/shared/agent-domain';
import {
  awaitPromptHandoffTailEffect,
  classifyTurnSubmissionFailure,
  createPromptHandoffRun as makePromptHandoffRun,
  drainCancelledPromptEffect,
  resolveOperationBatchDeliveryStatus,
  stopOutOfTurnActivityEffect,
  type PromptHandoffRun,
} from './turn-prompt-lifecycle';
import {
  isLoroRepoDocDeleted,
  normalizeSessionTurnInputConfig,
  redactFailureDetail,
} from '@lody/shared';
import {
  isSubscriptionQuotaEligible,
  type MachineProviderRateLimitsRefreshResponse,
} from '@lody/shared';
import {
  PROVIDER_RATE_LIMITS_REFRESH_MACHINE_BUDGET_MS,
  PROVIDER_RATE_LIMITS_REFRESH_SYNC_TIMEOUT_MS,
} from '@lody/shared/acp-startup-budget';
import { ProviderQuotaRefreshCache } from './provider-quota-refresh-cache';
import type { TonboHoldHandle } from '@/lib/tonbo-hold';
import type { TurnOutcome, TurnOutcomeFact, TurnResultAudience } from '@lody/shared/notifications';
import {
  isQuietBotWatchdogReply,
  isStandaloneCreateInputConfig,
  resolveEffectiveTurnAudience,
} from '@/lib/notifications/turn-notification-audience';
import {
  AcpAuthenticationManager,
  type AcpAuthenticationProgressEvent,
} from '@/agent/acp-authentication';
import { AcpBinaryUnsupportedPlatformError, getAcpBinaryManager } from '@/agent/acp-binary-manager';
import type { FetchAcpCapabilitiesOptions } from '@/agent/acp-capabilities';
import { AcpAuthenticationRequiredError, type SteerOutcomeResult } from '@/agent/agent-client';
import type { GoalPromptControl } from '@/agent/goal-control';
import {
  classifyManagedRuntimeFailureReason,
  formatManagedRuntimeFailureMessage,
  getManagedAgentRuntimeManager,
  type ManagedRuntimeName,
  type ManagedRuntimeProgressEvent,
  ManagedRuntimeUnsupportedPlatformError,
} from '@/agent/managed-agent-runtime';
import { discoverManagedPiExtensions } from '@/agent/pi-extensions';
import { getAcpCapabilitySourceVersion, resolveACPProcessLaunch } from '@/agent/setting';
import { sessionMcpAuthRevisionsChanged } from '@/agent/session-mcp-resolver';
import { captureCli } from '@/lib/analytics/posthog';
import { ConcurrentQueue } from '@/lib/concurrent-queue';
import {
  readMachineLocalProjects,
  resolveWorkspaceLocalProjectRootPathWithRetry,
  readLocalProjectRootResolveSyncTimeoutMs,
} from '@/lib/local-project-meta';
import type { LoroDocumentManager, SessionDocument } from '@/lib/loro/doc';
import { subscribeSessionChanges } from '@/lib/loro/doc';
import type {
  OutOfTurnPresencePort,
  SessionActivePresenceLease,
  SessionActivePresencePhase,
  SessionInitializationStall,
} from '@/lib/loro/session-active-presence';
import { SYNC_CONFIRMATION_TIMEOUT_MS, withTimeout } from '@/lib/loro/timeout-utils';
import type { MemoryPressureEvictionResult } from '@/lib/session-gc-manager';
import type { OperationInboxLegacy } from '@/orchestration/inbox/legacy';
import { InboxExecutionRejected } from '@/orchestration/inbox/admission-failure';
import {
  batchHistoryMembers,
  batchPreview,
  type InboxBatch,
  type InboxInput,
  type InboxScope,
  type InboxTurnBinding,
  type InboxTurnDecision,
} from '@/orchestration/inbox/model';
import { sessionExecutionResource } from '@/orchestration/platform/session-resources';
import { TURN_BUDGETS } from './turn-budgets';
import { formatErrorMessage, formatReportedError } from '@/utils/format-error';
import {
  DEGRADED_ACP_STARTUP_RETRY_DELAY_MS,
  describeSessionStartFailure,
  hadIncompleteStartCleanup,
  isTransientSessionStartError,
  jitterSessionStartRetryDelay,
  SESSION_START_RETRY_DELAYS_MS,
  sessionStartRetryMode,
  takeSessionStartRetry,
  type SessionStartStage,
} from './session-start-stage';
import type { Logger } from '@/utils/logger';
import { startTraceSpan, traceAsync } from '@/utils/trace-span';
import type { AuthMethod, ContentBlock } from '@/agent/drivers/protocol-driver';
import type { ModelInfo } from '@lody/shared';
import {
  type AcpCapabilityCacheEntry,
  type AcpCommandSummary,
  type AcpConfigOptionSummary,
  type AcpConfigOptionValue,
  type AcpModelControls,
  acpOwnsSessionTitleGeneration,
  type ACPSessionId,
  type ACPTurnConfig,
  type AgentConfigCliType,
  type AgentConfigId,
  type AgentConfigMeta,
  type AgentType,
  assertManagedAgentAccountProfileConfig,
  assertManagedCodexProfileConfig,
  classifyAcpCapabilityRegression,
  classifyDegradedAcpStartup,
  createReplayPromptBuilder,
  type BuiltinRuntimeOverrides,
  type ReplayPromptBuilderOptions,
  type ChatFailedCode,
  type ChatFailedReason,
  type CustomAcpLaunchSpec,
  decideAcpCapabilityRefreshCache,
  type DegradedAcpStartupReason,
  getMachineHostType,
  getMachineRoomId,
  getManagedBuiltinRuntimeByAgentType,
  getManagedBuiltinRuntimeByRuntimeName,
  getServerNow,
  getSessionRoomId,
  hasBuiltinRuntimeOverrideValues,
  hasEmptyModelSelectOption,
  hasUsableAcpModelCatalog,
  hasManagedAccountProfile,
  usesManagedBuiltinRuntime,
  hasRecentResumeNotice,
  isAgentIdentityDifferent,
  isReplayEntryExcluded,
  isSessionCollaborationStopped,
  type IssuePRMention,
  type LocalProjectId,
  type MachineAcpAuthenticateRequestValidated,
  type MachineAcpAuthenticateResponse,
  type MachineAcpAuthenticationProgressMessage,
  type MachineAcpAuthMethodSummary,
  type MachineAcpBinaryInstallRequestValidated,
  type MachineAcpBinaryInstallResponse,
  type MachineAcpBinaryProgressMessage,
  type MachineAcpBinaryStatusRequestValidated,
  type MachineAcpBinaryStatusResponse,
  type MachineAcpCapabilitiesRefreshRequestValidated,
  type MachineAcpCapabilitiesRefreshResponse,
  type MachineId,
  type MachineMeta,
  type MachineLifecycleCapability,
  type MachinePiExtensionsResponse,
  type MachinePingRequestValidated,
  type MachinePingResponse,
  type MachineResourceInfo,
  type MachineStatusRequestValidated,
  type MachineStatusResponse,
  type ProjectRef,
  REGISTRY_ACP_AGENTS,
  type RegistryAcpAgent,
  type ReplayPromptResult,
  resolveActiveAssistantTurnId,
  resolveBaseBranchPreference,
  resolveConfiguredModelId,
  resolvePendingAgentSwitchHandover,
  resolveProjectGitHubRepo,
  resolveProjectRemoteRepo,
  resolveSessionAcpIdentity,
  resolveSessionAuthoredText,
  normalizeSessionInputBlocks,
  readMessageAuthor,
  resolveSessionExecutionInputBlocks,
  serializeCustomAcpLaunchSpec,
  SessionCancelRequestValidated,
  SessionChatRequestValidated,
  SessionCreateRequestValidated,
  type SessionGoalAction,
  type SessionGoalResponse,
  SessionHistoryInput,
  type SessionId,
  type SessionPendingAcpFork,
  type SessionPendingAgentSwitchHandover,
  type SessionProjectRun,
  type SessionInputBlock,
  type SessionMeta,
  SessionStatusFactory,
  type SessionSteerOperationRecord,
  type SessionSteerResponse,
  type SessionTurnInputConfig,
  usesAcpProtocolAuthentication,
  type WorkspaceId,
} from '@lody/shared';
import {
  createLocalProjectBranchSelector,
  localProjectsLegacy,
} from '@lody/shared/node/local-project';
import { findProgressMessageId } from '@lody/shared/session-data';
import { Cause, Clock, Data, Deferred, Effect, Exit, Fiber, FiberMap, Random, Scope } from 'effect';
import { createHash, randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { join as joinPath } from 'node:path';
import {
  isProfileReady,
  resolveProfileForProvider,
  toProfileExecution,
  type ResolvedManagedProfile,
} from '../agent/managed-profile';
import { getCodexProfileStore } from '../agent/codex-profile-store';
import {
  classifyCapacityFailure,
  extractCapacityResetAt,
  getACPErrorFailureCode,
  getACPErrorUserMessage,
  isAcpForkError,
  isAcpResumeError,
  isAgentDisconnectedError,
  isAuthenticationRequiredACPError,
  isNonSessionResourceNotFoundACPError,
  mapACPErrorToFailureReason,
  parseACPError,
  shouldRecoverStaleACPConnectionPrompt,
  shouldTerminateOnACPError,
} from './acp-error-classification';
import type { MachineAccessVerification } from './session-access-retry';
import {
  createSessionBackend,
  getSteerOperationId,
  pauseQueuedDrafts,
  type SessionBackend,
} from './session-backend';
import {
  interruptedTurnContinuationId,
  isTurnInterruptedByProcessEnd,
  planInterruptedTurnContinuation,
} from './interrupted-turn-continuation';
import {
  findLastHistoryEntry,
  isTerminalInputStatus,
  resolveDispatchAcpSessionId,
} from './session-dispatch-logic';
import {
  dispatchAuthority,
  hasOtherDispatchClaim,
  pendingDispatchPatch,
  terminalDispatchPatch,
  type ObservedTurn,
  type InputSettlement,
  type InputSettlementResult,
} from './turn-settlement';
import { buildPrompt } from './session-execution-helpers';
import {
  AgentSwitchHistorySyncError,
  AgentSwitchPrepareIoError,
  AgentSwitchValidationError,
  applySwitchLaunchOverlay,
  CONTEXT_FREE_RESTORE_MESSAGE,
  hasPriorReplayableEntryBefore,
  isActiveHandoverPlan,
  makeHandoverWriteFence,
  prepareTurnHandover,
  runPromptWithHandover,
  shouldRetireMountedSessionForAgentIdentity,
  type TurnHandoverCommitPorts,
  type TurnHandoverPlan,
  type TurnHandoverPreparePorts,
} from './session-agent-switch';
import { resolveSessionLaunchConfig } from './session-launch-config-resolver';
import type { ISession, SessionManager } from './session-manager';
import {
  cancelTurnWorkflow,
  makeTurnRegistry,
  type ActiveStopPreparation,
  type InactiveStopOutcome,
  type PendingInputCancellationPolicy,
  type TurnHandle,
  type TurnRegistry,
} from './turn-control';
import { readLodyDataDiskInfo } from '@/lib/machine-disk';
import type { SessionConfig } from './types';
import { isAllocatedSessionBranchName } from './worktree/branch-name-allocation';
import {
  GIT_EXECUTABLE_NOT_FOUND_CODE,
  isGitExecutableNotFoundError,
} from './worktree/git-process-error';

type RestoreAcpPlan =
  | { kind: 'resume'; acpSessionId: ACPSessionId; source: 'request' | 'meta' }
  | { kind: 'materialize-fork'; pendingAcpFork: SessionPendingAcpFork }
  | { kind: 'fresh' };

function resolveRestoreAcpPlan(input: {
  requestedResumeSessionId: ACPSessionId | undefined;
  meta: SessionMeta | undefined;
}): {
  plan: RestoreAcpPlan;
  storedOwnedAcpSessionId: ACPSessionId | undefined;
} {
  const identity = resolveSessionAcpIdentity(input.meta);
  const storedOwnedAcpSessionId = identity.kind === 'owned' ? identity.acpSessionId : undefined;
  const requested = input.requestedResumeSessionId?.trim() as ACPSessionId | undefined;
  if (requested) {
    return {
      plan: { kind: 'resume', acpSessionId: requested, source: 'request' },
      storedOwnedAcpSessionId,
    };
  }
  if (identity.kind === 'owned') {
    return {
      plan: { kind: 'resume', acpSessionId: identity.acpSessionId, source: 'meta' },
      storedOwnedAcpSessionId,
    };
  }
  if (identity.kind === 'pending-fork') {
    return {
      plan: { kind: 'materialize-fork', pendingAcpFork: identity.pendingAcpFork },
      storedOwnedAcpSessionId,
    };
  }
  return { plan: { kind: 'fresh' }, storedOwnedAcpSessionId };
}

type PluginStopReason = import('@lody/plugin-sdk').TurnStopReason;
export function setTurnIdle(doc: SessionDocument, inputId: string | undefined) {
  return doc.setStatus(SessionStatusFactory.idle(), undefined, { inputId });
}

type FinalizeTurnContext = {
  stopReason?: PluginStopReason;
  userTurnId?: string;
  sessionId: SessionId;
  session: ISession;
  sessionDoc: SessionDocument;
  turnId: string;
  project?: ProjectRef;
  isTurnCancelled?: () => boolean;
  abortSignal?: AbortSignal;
  /**
   * False when the prompt returned without the agent ever emitting output. The
   * turn is still finalized (diff stats, dirty-worktree probe, and PR detection
   * all stay correct), but it must not be announced as a completed answer.
   */
  producedOutput?: boolean;
};

type InboxExecutionHandle = Awaited<ReturnType<OperationInboxLegacy['openExecution']>>;

function mcpSelectionChanged(session: ISession, input: SessionTurnInputConfig): boolean {
  const selected = new Set(input.mcpServerIds ?? []);
  const mounted = new Set(session.getMcpServerIds?.() ?? []);
  return selected.size !== mounted.size || [...selected].some((id) => !mounted.has(id));
}

/** One message per definite encrypted refusal; only a sender without rights reads as one. */
function encryptedRefusalMessage(
  reason: Exclude<
    Extract<
      import('@/lib/e2ee/agent-execution').EncryptedExecutionClaim,
      { state: 'denied' }
    >['reason'],
    undefined
  >
): string {
  switch (reason) {
    case 'e2ee_machine_not_shared':
      return 'e2ee_machine_not_shared: 机器或本地项目未共享，请联系机器所有者。';
    case 'e2ee_sender_not_authorized':
      return 'e2ee_sender_not_authorized: The sender is not authorized to run turns in this encrypted workspace now, so this turn will not run.';
    case 'e2ee_machine_not_member':
      return 'e2ee_machine_not_member: This machine is no longer a member of this encrypted workspace, so it cannot run this turn.';
    case 'e2ee_signature_missing':
      return 'e2ee_signature_missing: This encrypted turn has no signature, so it will not run. Send it again.';
    case 'e2ee_signature_invalid':
      return 'e2ee_signature_invalid: This encrypted turn does not match its signature, so it will not run.';
    case 'e2ee_scope_mismatch':
      return 'e2ee_scope_mismatch: This encrypted turn was signed for another conversation or machine, so it will not run here.';
    case 'e2ee_fork_halted':
      return 'e2ee_fork_halted: Execution is halted because a conflicting workspace ledger claim was observed for the machine owner. Resolve the fork claim from an active personal device before running new turns.';
    case 'e2ee_ledger_fork_conflict':
      return 'e2ee_ledger_fork_conflict: This encrypted turn carries a ledger claim that conflicts with this machine’s verified workspace ledger, so it will not run.';
    case 'e2ee_ledger_claim_unverifiable':
      return 'e2ee_ledger_claim_unverifiable: This encrypted turn’s ledger claim could not be verified against this machine’s verified workspace ledger, so it will not run.';
  }
}

const TURN_FINALIZATION_STAGE_WARN_MS = 5_000;
const ACP_MAINTENANCE_COMMANDS_WAIT_MS = 2_000;
/** Trailing history rows searched for the last assistant turn and its user input. */
const DEAD_TURN_SCAN_ROWS = 64;
const automationCancelKey = (sessionId: SessionId, turnId: string): string =>
  `${sessionId}\0${turnId}`;
// Renderer, local IPC, and Machine RPC wait at most 300s for the complete
// authentication workflow. Keep the post-login capability proof inside that
// envelope and leave a small delivery margin for the final response.
const ACP_AUTHENTICATION_WORKFLOW_DEADLINE_MS = 295_000;
const ACP_POST_AUTH_REFRESH_MAX_MS = 60_000;

/**
 * How long a fallback restore waits for the history CRDT to carry the prior
 * conversation before it gives up on replaying it. Long enough to cover a room
 * re-join after a daemon restart, short enough that a genuinely broken uplink
 * fails the turn instead of holding the user's message.
 */
const REPLAYABLE_HISTORY_SYNC_TIMEOUT_MS = SYNC_CONFIRMATION_TIMEOUT_MS;

/**
 * Shown in chat when a turn ends with no agent output at all. It names the most
 * common upstream cause without asserting it, because the adapter discarded the
 * real error before we could classify it.
 */
const SILENT_TURN_FAILURE_MESSAGE =
  'The agent ended the turn without producing any output. The model call most likely failed ' +
  'upstream (a context-length or rate-limit rejection is the usual cause) and the agent ' +
  'reported it as a normal completion instead of an error. Retry your message, or start a ' +
  'new session if this conversation has grown too long.';

type TurnFinalizationEffects = {
  onRecoveredTurnFinished?: (
    sessionId: SessionId,
    sessionDoc: SessionDocument,
    backend: SessionBackend,
    turnId: string,
    endedAt: number,
    stopReason: 'cancelled' | 'error' | 'unknown'
  ) => void;
  finalizeACPState: (
    sessionId: SessionId,
    turnId?: string,
    stopReason?: PluginStopReason,
    continuedBy?: string
  ) => Promise<void>;
  persistCodeCollabTurnDiffs?: (
    sessionId: SessionId,
    turnId: string,
    signal?: AbortSignal
  ) => Promise<boolean>;
  flushSessionUsage: (sessionId: SessionId) => Promise<void>;
  detectAndAssociatePR: (ctx: {
    sessionId: SessionId;
    session: ISession;
    sessionDoc: SessionDocument;
    project?: ProjectRef;
    branchName?: string | null;
    signal?: AbortSignal;
  }) => Promise<{ readonly baseBranch: string } | null>;
  /** Publish workspace dirty/unpushed flags independently of turn edit evidence. */
  syncWorkspaceGitState: (
    sessionId: SessionId,
    session: ISession,
    signal?: AbortSignal
  ) => Promise<void>;
  refreshCodeCollabSharedState?: (sessionId: SessionId, signal?: AbortSignal) => Promise<void>;
  onTurnOutcome?: (fact: TurnOutcomeFact) => Promise<void>;
};

type ApplyModeAndModelConfig = SessionTurnInputConfig & {
  configOptionValues?: Record<string, AcpConfigOptionValue>;
};

class SteerWaitEnded extends Error {}

/** Cancels only the local wait; the caller retains ownership of any submitted work. */
async function waitForSteer<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let onAbort: (() => void) | undefined;
  const stopped = new Promise<never>((_, reject) => {
    onAbort = () => reject(new SteerWaitEnded('The target turn is no longer accepting steer'));
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
  try {
    return await Promise.race([work, stopped]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

type SessionGoalTurnRequest = {
  sessionId: SessionId;
  control: GoalPromptControl;
  userId: string;
  userName: string;
  userEmail: string;
};

type TurnInvocation = {
  /** Causal input Turn for authorization and durable provenance. */
  sourceTurnId: string;
  requesterUserId?: string;
  inputConfig: SessionTurnInputConfig;
  compactInputConfig?: SessionTurnInputConfig | null;
  /** Strictly author-derived causal sender (never overridden by `_lodyStandaloneCreate`). */
  notificationAudience?: TurnResultAudience;
  /** True when the persisted turn carries `_lodyStandaloneCreate: true`. */
  standaloneCreate?: boolean;
  /** Bound to this promoted Bot wake only. A steer replaces the invocation. */
  botWatchdog?: boolean;
};

type SessionStopFailurePhase = 'cancel' | 'timeout' | 'terminate';

type TurnHistoryProgress = 'unchanged' | 'repaired' | 'retry';

type TurnRuntimeState = {
  readonly handle: TurnHandle<TurnRuntimeState>;
  pluginStopReason?: PluginStopReason;
  sessionId: SessionId;
  readonly sessionDoc: SessionDocument;
  settlement?: {
    port: NonNullable<SessionBackend['turnSettlement']>;
    binding: InboxTurnBinding;
    decision?: InboxTurnDecision;
  };
  /** Logical chain tail exposed to Web, cancel, and optimistic steer validation. */
  readonly turnId: string;
  userTurnId?: string;
  invocation?: TurnInvocation;
  /** Encrypted only: whose authority admitted the claimed turn's verified signer. */
  encryptedPrincipal?: 'owner' | 'member' | 'derived';
  /** Encrypted member turns only: the verified origin device and reached projects. */
  encryptedOrigin?: { requesterDevice: string; localProjectIds: readonly string[] };
  /** Inputs derived from this member turn so far (owner decision: bounded per origin). */
  encryptedDerivations?: Set<string>;
  inboxNotificationWork?: { userId: string; originTurnIds: string[] };
  goalControl?: GoalPromptControl;
  session?: ISession;
  project?: ProjectRef;
  promptStarted: boolean;
  readonly promptInFlight: boolean;
  promptFailed: boolean;
  readonly finalizeStarted: boolean;
  finalizeCompleted: boolean;
  failureFinalized?: boolean;
  notificationOutcome?: TurnOutcome;
  capacityFailure?: SessionAutomationObservation['capacityFailure'];
  /** Publish-once latch for the workspace git-state flags; both cancel routes read it. */
  workspaceGitStateSynced: boolean;
  prePromptFailureRecorded: boolean;
  /** Start step in progress; cleared once a Session is bound, so later failures name none. */
  startStage?: SessionStartStage;
  readonly cancelRequested: boolean;
  /**
   * Shutdown interrupted this input's running prompt; the user did not stop it. Its
   * cancellation keeps the dispatch claim in Session metadata, exactly as a crash
   * leaves it, so the next start continues the Turn once.
   */
  readonly interruptedByProcessEnd: boolean;
  readonly pendingInputOnCancel: PendingInputCancellationPolicy;
  readonly workHoldId: string;
  workHoldActive: boolean;
  readonly awaitingPermissionRequestIds: Set<string>;
  releaseFailure?: unknown;
  /** An explicit interrupt keeps queued input eligible, unlike ordinary Stop. */
  resumeQueueAfterInterrupt?: boolean;
  releaseParentAdmission?: () => void;
  rawPromptCompletion?: Promise<void>;
  /** Authoritative L3 submission verdict (`inserted` | `rejected_before_insert` | `transport_ambiguous`). */
  submissionOutcome?: SubmissionOutcome;
  disconnectedTransport?: boolean;
  inboxOwner?: InboxExecutionHandle;
  /** Withdraw rather than release the unsubmitted Inbox execution at turn end. */
  withdrawInboxExecution?: boolean;
  cancelFinalized: boolean;
  /** One drain deadline shared by Stop and the cancellation finalizer. */
  cancellationDrain?: Promise<void>;
  reportedStopFailures?: Set<SessionStopFailurePhase>;
  steerWaitController?: AbortController;
  /** Submitted handoff steer whose verdict may trail the yielded prompt's answer. */
  pendingHandoffSteerOutcome?: Promise<SteerOutcomeResult>;
  /** Local transfer only. Never joins a provider verdict or prompt completion. */
  publishingHandoff?: Deferred.Deferred<void>;
  pendingSteerConfig?: Set<Promise<void>>;
  interruptRequested: boolean;
  terminateSessionOnCancel: boolean;
  /** Logical prompt tail currently owned by the one session-owner fiber. */
  activePromptRun?: PromptHandoffRun;
  /** Serialized ancillary finalization for yielded logical turns. */
  yieldedFinalization: Promise<void>;
  /** Serialized history projection chain for this turn's Inbox completion batch. */
  inboxBatchHistory?: Promise<void>;
  /** Cancels deferred RPC batch projection if release times out or fails before freeing the slot. */
  inboxBatchHistoryAbort?: AbortController;
  afterRelease: Array<() => Promise<unknown>>;
  workspaceFinalizationDeadlineMs?: number;
  pendingSession?: Promise<ISession>;
  /**
   * Latched when the initialization stall watchdog halted this turn. The halt is
   * a FAILURE, not a cancellation, so the scope finalizer takes
   * `finalizeStalledInitializationEffect` instead of
   * `finalizeCancelledTurnEffect` — the race interrupts the losing body fiber,
   * which would otherwise read as a user cancellation.
   */
  readonly initializationStalled: boolean;
  fiber?: Fiber.Fiber<unknown, unknown>;
};

export type { PendingInputCancellationPolicy };

export type SessionExecutionSnapshot = {
  /** Assistant turn currently owned by this service, if any. */
  activeTurnId?: string;
  /** True only while a turn runtime is registered and still owns cleanup. */
  hasActiveTurn: boolean;
  /**
   * True when the active turn is waiting for session creation/restoration.
   * Stale SessionManager pending promises without a registered turn must not
   * block dispatch of newer messages after cancellation.
   */
  hasBlockingPendingCreate: boolean;
  /** True when an existing ACP/session resource can be reused by a follow-up turn. */
  hasReusableSession: boolean;
  /** True while edit-and-resend owns the durable history tail. */
  hasRewriteBarrier: boolean;
  /**
   * Set when the active turn ended but could not confirm releasing its execution
   * resources. Diagnostic only: retirement detaches the failed Agent and returns
   * the input slot before the next turn. Normal release keeps its process for reuse.
   */
  releaseBlocked?: { reason: string };
};

/** A bound failure may outlive its writer. Keep the provider detail in
 * history only, and derive the same notice ID from the durable binding. */
export function buildChatFailureNotice(
  reason: ChatFailedReason,
  message?: string,
  code?: ChatFailedCode,
  meta?: { resetAt?: string; resetAtEpochSeconds?: number },
  decision?: InboxTurnDecision
): SessionHistoryInput {
  const noticeId = decision
    ? createHash('sha256')
        .update(
          JSON.stringify([
            decision.generation,
            decision.sessionId,
            decision.executionId,
            decision.inputId,
            decision.assistantId,
          ])
        )
        .digest('hex')
    : randomUUID();
  type SessionHistoryItemInput = NonNullable<SessionHistoryInput['items']>[number];
  const noticeItem: SessionHistoryItemInput = {
    type: 'system_notice',
    text: undefined,
    name: 'chat_failed',
    meta: {
      reason,
      ...(code ? { code } : {}),
      message,
      ...(meta?.resetAt ? { resetAt: meta.resetAt } : {}),
      ...(meta?.resetAtEpochSeconds !== undefined
        ? { resetAtEpochSeconds: meta.resetAtEpochSeconds }
        : {}),
    },
  };
  return {
    id: `system-notice-${noticeId}`,
    ...(decision ? { userTurnId: decision.inputId } : {}),
    role: 'system',
    timestamp: (decision ? new Date(decision.endedAt) : new Date()).toISOString(),
    read: undefined,
    userId: undefined,
    fileDiff: [],
    items: [noticeItem],
  };
}

function appliedSteer(meta: SessionMeta | null | undefined, inputId: string) {
  const record = meta?.steerOperationLedger?.[getSteerOperationId(inputId)];
  return record?.userTurnId === inputId && record.delivery === 'applied' ? record : undefined;
}

type LateInputCache = Pick<
  SessionExecutionService,
  'recordTerminalUserTurnStatusWithoutEntry' | 'clearTerminalUserTurnStatusWithoutEntry'
>;

/** A conflict is positive evidence. Never remember the losing verdict as a late write. */
function observeTerminalInput(
  cache: LateInputCache,
  sessionId: SessionId,
  { inputId, status }: Pick<InputSettlement, 'inputId' | 'status'>,
  result: InputSettlementResult | 'pending'
): InboxTurnDecision['status'] | undefined {
  if (result === 'pending' || result === 'missing-input')
    cache.recordTerminalUserTurnStatusWithoutEntry?.(sessionId, inputId, status);
  else cache.clearTerminalUserTurnStatusWithoutEntry?.(sessionId, inputId);
  if (result === 'pending' || result === 'superseded') return;
  return typeof result === 'object' ? result.retained : status;
}

/** Only the input. No ACP flush, lease acquisition or execution side effects. */
export async function settleSessionInput(
  cache: LateInputCache,
  backend: SessionBackend,
  sessionId: SessionId,
  input: Omit<InputSettlement, 'generation'>,
  generation?: string
) {
  const port = backend.turnSettlement;
  if (port) {
    const result = await port.settleInput({ ...input, generation: generation ?? port.generation });
    return observeTerminalInput(cache, sessionId, input, result);
  }
  const { inputId, status, cancellationReason } = input;
  const { matched } = await backend.applyHistoryAction({
    kind: 'user-status',
    turnId: inputId,
    status,
    ...(status === 'canceled' ? { cancellationReason } : {}),
  });
  return observeTerminalInput(cache, sessionId, input, matched ? 'settled' : 'missing-input');
}

const describeReleaseFailure = (failure: unknown): string =>
  Cause.isCause(failure)
    ? (Cause.pretty(failure).split('\n')[0] ?? 'Unknown release failure')
    : formatErrorMessage(failure);

type TurnCancellationFinalizerOptions = {
  sessionId: SessionId;
  sessionDoc: SessionDocument;
  turnId: string;
  userTurnId?: string;
  session?: ISession | null;
  pendingSession?: Promise<ISession>;
  terminateSession?: boolean;
  reportTurnError?: boolean;
};

type VisibleSessionTurnContext = {
  turnId: string;
  runtime: TurnRuntimeState;
  setUnhandledErrorContext: (context: VisibleSessionTurnUnhandledErrorContext) => void;
  bindSession: (session: ISession) => void;
  trackPendingSession: (
    pendingSession: Promise<ISession> | (() => Promise<ISession>),
    options?: { terminateOnCancel?: boolean }
  ) => Effect.Effect<ISession, unknown, never>;
  abortIfCancelled: (options?: {
    terminateSession?: boolean;
  }) => Effect.Effect<void, unknown, never>;
  openAssistantEntry: (options?: {
    analytics?: VisibleSessionTurnAnalytics;
    unhandledErrorContext?: VisibleSessionTurnUnhandledErrorContext;
  }) => Effect.Effect<void, unknown, never>;
  prompt: (promptBlocks: ContentBlock[]) => Effect.Effect<void, unknown, never>;
  /**
   * `scope` resolves, on this machine, every local project the turn can reach. An
   * encrypted claim returns the authorized set; the turn must not start outside it.
   */
  claimExecution: (
    scope: () => Promise<readonly LocalProjectId[]>
  ) => Effect.Effect<readonly LocalProjectId[] | undefined, unknown, never>;
};

type VisibleSessionTurnAnalytics = {
  dispatchMode: 'start' | 'continue';
  inputBlockCount: number;
  cliType?: AgentConfigCliType;
  agentType?: string;
  dispatchSource?: SessionDispatchSource;
};

type VisibleSessionTurnUnhandledErrorContext = {
  code: string;
  describe: (error: unknown) => string;
  onUnhandledError?: (error: unknown) => Promise<void>;
};

type VisibleSessionTurnOptions = {
  inboxBatch?: InboxBatch;
  sessionId: SessionId;
  sessionDoc: SessionDocument;
  session?: ISession;
  userTurnId?: string;
  invocation?: TurnInvocation;
  /**
   * Turn that deterministically owns the assistant history entry. Inbox
   * uses its system Turn here while leaving userTurnId absent so it cannot
   * mutate user dispatch status or pointers.
   */
  assistantEntryParentTurnId?: string;
  /** Goal action this turn runs; the agent receives it as prompt metadata. */
  goalControl?: GoalPromptControl;
  onTurnStarted?: () => Promise<boolean>;
  /**
   * How the turn payload reached this machine. 'rpc' turns can start before the
   * user's history entry syncs locally, so their turn-scoped history writes go
   * through a TurnHistoryGate (created in beginConversationTurn).
   */
  dispatchSource?: SessionDispatchSource;
  unhandledErrorCode: string;
  describeUnhandledError: (error: unknown) => string;
  onUnhandledError?: (error: unknown) => Promise<void>;
};

type VisibleSessionTurnPlan = {
  options: VisibleSessionTurnOptions;
  body: (ctx: VisibleSessionTurnContext) => Effect.Effect<void, unknown, Scope.Scope>;
};

/** How the turn payload reached this machine (RPC fast path vs CRDT history vs queue promotion). */
export type SessionDispatchSource = 'rpc' | 'crdt' | 'queue' | 'inbox' | 'goal';

type SessionDispatchOptions = {
  inboxBatch?: InboxBatch;
  notificationAudience?: TurnResultAudience;
  dispatchSource?: SessionDispatchSource;
  /** Goal action this turn exists to run; travels to the agent as prompt metadata. */
  goalControl?: GoalPromptControl;
  /**
   * Runs only after this process has synchronously claimed the per-Session
   * visible-turn owner. Goal uses this to append its system cause without
   * racing a user dispatch between the idle check and the history write. False
   * means an external durable claim lost contention; the turn is released
   * without history, ACP, failure, or settlement side effects.
   */
  onTurnClaimed?: () => Promise<boolean>;
  /** Runs immediately before the request can cross into the ACP provider. */
  onTurnStarted?: () => Promise<boolean>;
};

export type PreparedSessionDispatchRequest =
  | { mode: 'create'; request: SessionCreateRequestValidated }
  | { mode: 'continue'; request: SessionChatRequestValidated };

export type PreparedSessionDispatchOptions = {
  sessionId: SessionId;
  sessionDoc: SessionDocument;
  userTurnId: string;
  invocation: TurnInvocation;
  dispatchSource: SessionDispatchSource;
  accessPromise: Promise<MachineAccessVerification>;
  requestPromise: Promise<PreparedSessionDispatchRequest>;
  isRetired?: () => boolean;
  onExecutionDeferred?: (wait?: 'automation-admission') => void | Promise<void>;
  onAccessAllowed: () => void | Promise<void>;
  onAccessDenied: (
    reason: MachineAccessVerification & { outcome: 'denied' }
  ) => void | Promise<void>;
  onAccessIndeterminate: (
    result: MachineAccessVerification & { outcome: 'indeterminate' }
  ) => void | Promise<void>;
};

class SessionTurnCancelled extends Data.TaggedError('SessionTurnCancelled')<{
  sessionId: SessionId;
  turnId: string;
}> {}

/**
 * User-visible copy for a turn stopped by the initialization stall watchdog.
 * Names the stage that went silent and how long it was given, so the message is
 * actionable rather than a bare "initialization failed".
 */
const formatInitializationStallMessage = (stall: SessionInitializationStall): string => {
  const seconds = (ms: number) => Math.round(ms / 1000);
  return (
    `Session initialization stopped making progress while ${stall.description}: ` +
    `no change for ${seconds(stall.stalledMs)}s (limit ${seconds(stall.budgetMs)}s). ` +
    'The turn was stopped instead of waiting indefinitely; send it again to retry.'
  );
};

class SessionTurnHalted extends Data.TaggedError('SessionTurnHalted')<{
  sessionId: SessionId;
  reason: ChatFailedReason;
}> {}

class SessionTurnExecutionDeferred extends Data.TaggedError('SessionTurnExecutionDeferred')<{}> {}

class SessionTurnClaimContended extends Data.TaggedError('SessionTurnClaimContended')<{
  sessionId: SessionId;
  turnId: string;
}> {}

class SessionTurnStartFenceFailed extends Data.TaggedError('SessionTurnStartFenceFailed')<{
  sessionId: SessionId;
  turnId: string;
  cause: unknown;
}> {}

const isSessionTurnCancelled = (error: unknown): error is SessionTurnCancelled => {
  return (
    typeof error === 'object' &&
    error !== null &&
    '_tag' in error &&
    error._tag === 'SessionTurnCancelled'
  );
};

const isSessionTurnHalted = (error: unknown): error is SessionTurnHalted => {
  return (
    typeof error === 'object' &&
    error !== null &&
    '_tag' in error &&
    error._tag === 'SessionTurnHalted'
  );
};

const isSessionTurnClaimContended = (error: unknown): error is SessionTurnClaimContended => {
  return (
    typeof error === 'object' &&
    error !== null &&
    '_tag' in error &&
    error._tag === 'SessionTurnClaimContended'
  );
};

const isSessionTurnStartFenceFailed = (error: unknown): error is SessionTurnStartFenceFailed => {
  return (
    typeof error === 'object' &&
    error !== null &&
    '_tag' in error &&
    error._tag === 'SessionTurnStartFenceFailed'
  );
};

function truncateAnalyticsString(value: string, maxLength = 1_000): string {
  return value.length > maxLength ? `${value.slice(0, maxLength)}...` : value;
}

export type SessionExecutionServiceDeps = {
  /** Only encrypted workspace composition installs this shared execution gate. */
  encryptedExecution?: EncryptedAgentExecution;
  encryptedWorkspace?: boolean;
  ensureCloudMachineAwake?: (request: {
    workspaceId: WorkspaceId;
    machineId: MachineId;
    requesterUserId?: string;
    localProjectId?: string;
    callerObservedOffline?: boolean;
  }) => Promise<unknown>;
  logger: Logger;
  sessionManager: SessionManager;
  workspaceDocument: LoroDocumentManager;
  machineId: MachineId;
  userId: string;
  workspaceId: WorkspaceId;
  preferredBaseBranch: string;
  tonboHold?: TonboHoldHandle;
  touchSession: (sessionId: SessionId) => void;
  holdSessionActivePresence: (
    sessionId: SessionId,
    phase?: SessionActivePresencePhase | null
  ) => Effect.Effect<SessionActivePresenceLease, unknown, Scope.Scope>;
  clearSessionActivePresence: (sessionId: SessionId) => void;
  outOfTurnPresence?: OutOfTurnPresencePort;
  setSessionActivePresencePhase: (
    sessionId: SessionId,
    phase: SessionActivePresencePhase | null,
    detail?: string
  ) => void;
  beginACPReplaySuppression: (sessionId: SessionId) => void;
  endACPReplaySuppression: (sessionId: SessionId) => void;
  beginConversationTurn: (
    sessionId: SessionId,
    userTurnId?: string,
    gateContext?: {
      dispatchSource?: SessionDispatchSource;
      sessionDoc: SessionDocument;
      deferACPUpdateTarget?: boolean;
    }
  ) => string;
  activateConversationTurnForACPUpdates: (sessionId: SessionId, turnId: string) => void;
  clearConversationTurn: (sessionId: SessionId, turnId: string) => void;
  clearActiveTurnId: (sessionId: SessionId, turnId: string) => void;
  buildAcpPromptBlocks: (args: {
    requesterUserId?: string;
    workspaceId: WorkspaceId;
    sessionId: SessionId;
    /** The input's history turn; an agent author adds a provenance header. */
    userTurnId?: string;
    inputBlocks: SessionInputBlock[];
    authoredInputBlocks?: readonly SessionInputBlock[];
    issuePRMentions?: IssuePRMention[];
    replayPromptText?: string;
  }) => Promise<ContentBlock[]>;
  applyAcpModeAndModel: (
    session: {
      sessionId: SessionId;
      acpSessionId: ACPSessionId | null;
      agentClient: unknown;
      getAgentIdentity?: () => { agentConfigId?: AgentConfigId };
    },
    config: ApplyModeAndModelConfig,
    context: {
      sessionDoc: SessionDocument;
      basedOnUserTurnId?: string;
      agentConfigId?: AgentConfigId | null;
      skipProviderSessionDefaults?: boolean;
      signal?: AbortSignal;
      deferPublish?: boolean;
    }
  ) => Promise<(() => void) | void>;
  createAssistantEntryForTurn: (
    sessionId: SessionId,
    sessionDoc: SessionDocument,
    turnId: string,
    modelInfo: ModelInfo | undefined,
    userTurnId?: string
  ) => Promise<void>;
  syncSessionBranchName: (
    sessionId: SessionId,
    session: ISession,
    signal?: AbortSignal
  ) => Promise<string | null>;
  turnFinalization: TurnFinalizationEffects;
  /** Borrow the existing bounded user-history gate before recovery list writes. */
  awaitTurnHistoryGate?: (sessionId: SessionId) => Promise<void>;
  recordChatFailure: (
    sessionDoc: SessionDocument,
    reason: ChatFailedReason,
    message?: string,
    code?: ChatFailedCode,
    meta?: { resetAt?: string; resetAtEpochSeconds?: number }
  ) => Promise<void>;
  recordSessionStopFailure: (
    sessionId: SessionId,
    turnId: string,
    failure: { phase: SessionStopFailurePhase; message: string }
  ) => Promise<void>;
  /** Persists the notice that agent work outliving this Turn ended unfinished. */
  recordNativeWorkInterrupted?: (sessionId: SessionId, turnId: string) => Promise<void>;
  /** Persists the notice that the agent ended this Turn as cancelled without a user Stop. */
  recordTurnCancelledByAgent?: (sessionId: SessionId, turnId: string) => Promise<void>;
  maybeGenerateAndStoreSessionTitle: (
    sessionId: SessionId,
    cliType: AgentConfigCliType,
    agentType: string,
    prompt: string,
    env?: Record<string, string>,
    customAcp?: CustomAcpLaunchSpec,
    runtimeOverrides?: BuiltinRuntimeOverrides
  ) => Promise<void>;
  processMessageQueue: (sessionId: SessionId) => Promise<void>;
  syncLiveActivitySummary?: (userId: string) => Promise<void>;
  collectMachineResources: () => Promise<MachineResourceInfo>;
  getMachineLifecycleCapability: () => MachineLifecycleCapability;
  /**
   * Returns true once any ACP or image lifecycle event belongs to the current
   * assistant turn. Prompt recovery must not replay the same user turn after
   * any event, because the adapter may already have acted on it. Missing state
   * must also refuse replay.
   */
  hasPromptEventsForTurn?: (sessionId: SessionId, turnId: string) => boolean;
  /**
   * Whether the turn emitted content, independently of replay safety. Metadata,
   * usage, checklist plans and lifecycle status do not establish a reply.
   * Drain pending image uploads before reading; successful image writes are content.
   * `undefined` means the turn is unobservable; the no-output guard fails open.
   */
  observePromptContentForTurn?: (
    sessionId: SessionId,
    turnId: string
  ) => boolean | undefined | Promise<boolean | undefined>;
  fetchAcpCapabilities: (
    cliType: AgentConfigCliType,
    agentType: string,
    env?: Record<string, string>,
    customAcp?: CustomAcpLaunchSpec,
    runtimeOverrides?: BuiltinRuntimeOverrides,
    options?: FetchAcpCapabilitiesOptions
  ) => Promise<{
    modes: NonNullable<MachineAcpCapabilitiesRefreshResponse['modes']>;
    models: NonNullable<MachineAcpCapabilitiesRefreshResponse['models']>;
    configOptions?: AcpConfigOptionSummary[];
    availableCommands?: AcpCommandSummary[];
    sessionFork: boolean;
    acknowledgedSteer: boolean;
    sessionTitle?: boolean;
    systemPrompt?: boolean;
    rateLimits?: LodyRateLimitsCapability;
    goalActions?: SessionGoalAction[];
    modelReasoningEfforts?: Record<string, string[]>;
    modelCapabilities?: Record<string, AcpModelControls>;
    capabilitySourceVersion?: string;
    /** Sign-in methods the probe read from `initialize`, when it could. */
    authMethods?: readonly AuthMethod[];
    /** Each model's own option list, when the refresh asked to read them. */
    modelConfigOptions?: Record<string, AcpConfigOptionSummary[]>;
  }>;
  /**
   * The `capabilitySourceVersion` a probe would stamp right now, resolved without
   * starting an agent. `undefined` when it cannot be known without that work, in
   * which case the persisted entry is never reused.
   */
  resolveAcpCapabilitySourceVersion: (input: {
    cliType: AgentConfigCliType;
    agentType: string;
    customAcp?: CustomAcpLaunchSpec;
    runtimeOverrides?: BuiltinRuntimeOverrides;
    magpieGatewayUrl?: string;
    env?: Record<string, string>;
  }) => Promise<string | undefined>;
  /** Evict idle sessions if system memory is under pressure */
  evictForMemoryPressure: (excludeSessionId?: SessionId) => Promise<MemoryPressureEvictionResult>;
  readMemoryBootstrap?: MemoryBootstrapReader;
  listBotConnectedChannels?: BotConnectedChannelsReader;
};

const shouldRedactEnvKey = (key: string): boolean => /token|secret|password|passwd|key/i.test(key);

const redactEnvForLog = (env?: Record<string, string>): Record<string, string> | undefined => {
  if (!env) {
    return undefined;
  }

  const redacted: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    redacted[key] = shouldRedactEnvKey(key) ? '***' : value;
  }

  return redacted;
};

const summarizeEnvForLog = (
  env?: Record<string, string>
):
  | {
      count: number;
      keys: string[];
      truncatedKeyCount?: number;
      redactedKeyCount: number;
    }
  | undefined => {
  const redacted = redactEnvForLog(env);
  if (!redacted) {
    return undefined;
  }

  const keys = Object.keys(redacted).sort();
  const previewKeys = keys.slice(0, 20);
  const redactedKeyCount = keys.filter((key) => shouldRedactEnvKey(key)).length;

  return {
    count: keys.length,
    keys: previewKeys,
    redactedKeyCount,
    ...(keys.length > previewKeys.length
      ? { truncatedKeyCount: keys.length - previewKeys.length }
      : {}),
  };
};

type AcpBinaryProgressSink = (message: MachineAcpBinaryProgressMessage) => void;

type AcpBinaryProgressOptions = {
  onAcpBinaryProgress?: AcpBinaryProgressSink;
  signal?: AbortSignal;
};

type InFlightAcpRefreshEntry = {
  consumers: Map<object, AcpBinaryProgressSink | undefined>;
  controller: AbortController;
  promise: Promise<MachineAcpCapabilitiesRefreshResponse>;
  settled: boolean;
  lastProgress?: MachineAcpBinaryProgressMessage;
};

type InFlightAcpBinaryInstallEntry = {
  consumers: Map<object, AcpBinaryProgressSink | undefined>;
  promise: Promise<MachineAcpBinaryInstallResponse>;
};

function createAcpRefreshAbortError(): DOMException {
  return new DOMException('ACP capability refresh was cancelled', 'AbortError');
}

type AcpAuthenticationOptions = {
  signal?: AbortSignal;
  onProgress?: (message: MachineAcpAuthenticationProgressMessage) => void;
};

type ResolvedMachineAcpCapabilitiesRefreshRequest = MachineAcpCapabilitiesRefreshRequestValidated &
  Pick<
    AgentConfigMeta,
    | 'cliType'
    | 'agentType'
    | 'customAcp'
    | 'runtimeOverrides'
    | 'magpieGatewayUrl'
    | 'env'
    | 'codexAuth'
    | 'accountProfile'
    | 'profileSharedAssets'
    | 'sessionDefaults'
  >;

const summarizeAcpAuthMethod = (method: unknown): MachineAcpAuthMethodSummary => {
  const record =
    typeof method === 'object' && method !== null
      ? (method as Record<string, unknown>)
      : ({} as Record<string, unknown>);
  const type =
    record.type === 'terminal' || record.type === 'env_var' ? record.type : ('agent' as const);
  const boundedString = (value: unknown, maxLength: number): string | undefined =>
    typeof value === 'string' ? value.slice(0, maxLength) : undefined;
  const id = boundedString(record.id, 1024);
  const name = boundedString(record.name, 4096);
  const description = boundedString(record.description, 16_384);
  return {
    type,
    ...(id !== undefined ? { id } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(Array.isArray(record.args) && record.args.every((arg) => typeof arg === 'string')
      ? { args: record.args.slice(0, 64).map((arg) => arg.slice(0, 4096)) }
      : {}),
  };
};

const managedRuntimeAgentType = (runtimeName: ManagedRuntimeName): string =>
  getManagedBuiltinRuntimeByRuntimeName(runtimeName)?.agentType ?? runtimeName;

const managedRuntimeProgressStatus = (
  phase: ManagedRuntimeProgressEvent['phase']
): MachineAcpBinaryProgressMessage['status'] => (phase === 'complete' ? 'installed' : phase);

const toManagedRuntimeProgressMessage = (
  machineId: MachineId,
  event: ManagedRuntimeProgressEvent
): MachineAcpBinaryProgressMessage => ({
  type: 'machine/acp-binary-progress',
  machineId,
  agentType: managedRuntimeAgentType(event.runtimeName),
  status: managedRuntimeProgressStatus(event.phase),
  downloadedBytes: event.downloadedBytes,
  totalBytes: event.totalBytes,
  percent: event.percent,
  platformArch: event.platformArch,
  version: event.version,
});

type TurnAnalyticsState = {
  turnId: string;
  startedAtMs: number;
  dispatchMode: 'start' | 'continue';
  hasReplayPrompt: boolean;
};

class DegradedRetirementTimeoutError extends Error {}

export class SessionExecutionService {
  private readonly clientLossRawWork = createDaemonLossTasks();
  inspectClientLoss() {
    return {
      turns: this.getActiveTurnIds().length,
      bookkeeping: this.ownedWork.size + this.clientLossRawWork.size,
    };
  }

  private readonly completionPublicationAbort = new AbortController();

  stopCompletionPublication(): void {
    this.completionPublicationAbort.abort();
  }

  private readonly shutdownAbort = new AbortController();
  private machineIdentityRestoreSealed = false;

  isMachineIdentityRestoreIdle(): boolean {
    // An execution owner can exist before its active presence is published.
    return !this.machineIdentityRestoreSealed && this.turnControl.size() === 0;
  }

  stopNewIdentityRestoreExecutions(): void {
    this.machineIdentityRestoreSealed = true;
  }

  private readonly ownedWork = new Set<Promise<unknown>>();
  /** Tracks post-release completion publications so late `settle` calls still arm `settleIfLatest`. */
  private readonly pendingCompletionSettles = new Map<SessionId, { settleOnCompletion: boolean }>();
  private ownBookkeeping<T>(sessionId: SessionId, work: Promise<T>): Promise<T | undefined> {
    const observed = work.catch((error: unknown) => {
      this.deps.logger.warn(`[${sessionId}] Turn bookkeeping failed: ${formatErrorMessage(error)}`);
      return undefined;
    });
    this.ownedWork.add(observed);
    void observed.then(() => {
      this.ownedWork.delete(observed);
      daemonLossObserver.changed();
    });
    return observed;
  }
  private async runBookkeepingStage<T>(
    sessionId: SessionId,
    stage: string,
    run: () => Promise<T>
  ): Promise<T | undefined> {
    return withTimeout(
      this.ownBookkeeping(sessionId, Promise.resolve().then(run)),
      TURN_BUDGETS.bookkeepingMs,
      `${stage} timed out`
    ).catch((error: unknown) => {
      this.deps.logger.warn(`[${sessionId}] ${stage}: ${formatErrorMessage(error)}`);
      return undefined;
    });
  }
  private async runWorkspaceFinalization(
    sessionId: SessionId,
    turnId: string,
    run: (signal: AbortSignal) => Promise<unknown>,
    parentSignal?: AbortSignal
  ): Promise<void> {
    const runtime = this.getTurnRuntime(sessionId, turnId);
    const now = Date.now();
    const deadline =
      runtime?.workspaceFinalizationDeadlineMs ?? now + TURN_BUDGETS.workspaceStatsMs;
    if (runtime) runtime.workspaceFinalizationDeadlineMs = deadline;
    const remaining = deadline - now;
    if (this.shutdownAbort.signal.aborted) return;
    if (remaining <= 0) return this.deps.logger.warn(`[${sessionId}] Workspace stats expired`);
    const controller = new AbortController();
    const signal = AbortSignal.any([
      controller.signal,
      this.shutdownAbort.signal,
      ...(parentSignal ? [parentSignal] : []),
    ]);
    try {
      signal.throwIfAborted();
      const wait = waitForSteer(run(signal), signal);
      await withTimeout(wait, remaining, 'Workspace statistics deadline');
    } catch (error) {
      this.deps.logger.warn(
        `[${sessionId}] Skipping workspace finalization: ${formatErrorMessage(error)}`
      );
    } finally {
      controller.abort();
    }
  }
  waitForImageUploads(id: SessionId, turnId: string | undefined, uploads: Promise<unknown>) {
    const owned = this.ownBookkeeping(id, uploads);
    const turn = turnId ?? this.turnControl.get(id)?.turnId ?? '';
    return this.runWorkspaceFinalization(id, turn, () => owned);
  }
  async waitForInboxReleases(): Promise<void> {
    const releases = this.getActiveTurnIds().map(({ sessionId, turnId }) =>
      this.waitForTurnRelease(sessionId, turnId)
    );
    await withTimeout(
      Promise.all(releases),
      TURN_BUDGETS.shutdownReleaseWaitMs,
      'Active execution releases exceeded shutdown budget'
    ).catch(async (error: unknown) => {
      this.deps.logger.warn(formatErrorMessage(error));
      if (!this.shutdownAbort.signal.aborted) return;
      const receipts = this.turnControl.values().map(async ({ data: runtime }) => {
        const owner = runtime.inboxOwner;
        if (!owner || !this.liveInboxExecutionIds.has(owner.id)) return;
        this.deps.logger.warn(
          `[${runtime.sessionId}] Shutdown forced release ${owner.id}; result unknown`
        );
        await this.writeFailedRelease(owner);
        this.liveInboxExecutionIds.delete(owner.id);
        if (owner.batch) await this.operationInbox?.settleUnknown(owner.batch);
      });
      const results = await withTimeout(
        Promise.allSettled(receipts),
        TURN_BUDGETS.shutdownForcedWriteMs,
        'Shutdown release write timed out'
      ).catch((cause: unknown) => this.deps.logger.warn(formatErrorMessage(cause)));
      for (const result of results ?? [])
        if (result.status === 'rejected') this.deps.logger.warn(formatErrorMessage(result.reason));
    });
  }
  async drainInboxExecutions(): Promise<void> {
    // Completed executions can enqueue delivery while the first snapshot drains.
    while (this.ownedWork.size) await Promise.allSettled([...this.ownedWork]);
    const failures = this.turnControl
      .values()
      .flatMap(({ data: runtime }) => (runtime.releaseFailure ? [runtime.releaseFailure] : []));
    if (failures.length)
      this.deps.logger.warn(
        `Execution cleanup incomplete for ${failures.length} turns; continuing shutdown`
      );
  }
  async recoverUnreleasedInboxExecutions(): Promise<void> {
    for (const { data: runtime } of this.turnControl.values())
      if (runtime.releaseFailure) await this.requestReleaseRecovery(runtime.sessionId);
  }
  private notificationWork:
    | {
        originsForBatch: (batch: InboxBatch) => string[];
        pendingOrigins: (scope: InboxScope, origins: readonly string[]) => ReadonlySet<string>;
      }
    | undefined;
  private operationInbox: OperationInboxLegacy | undefined;
  private automationObservations: AutomationObservationSink | undefined;
  setAutomationObservations(sink: AutomationObservationSink | undefined): void {
    this.automationObservations = sink;
  }
  private automationAdmission:
    | ((args: {
        sessionId: SessionId;
        turnId: string;
        userId: string;
        origin: import('@lody/shared/automations').AutomationOrigin;
      }) => Promise<boolean>)
    | undefined;
  private automationSubmissionGuard:
    | ((
        sessionId: SessionId,
        turnId: string,
        origin: import('@lody/shared/automations').AutomationOrigin,
        binding: import('./automation-observations').ProviderBinding | null
      ) => boolean)
    | undefined;
  private automationBeforeAccept: SessionExecutionService['automationAdmission'];

  setAutomationAdmission(
    admit: SessionExecutionService['automationAdmission'],
    canSubmit?: SessionExecutionService['automationSubmissionGuard'],
    beforeAccept?: SessionExecutionService['automationAdmission']
  ): void {
    this.automationAdmission = admit;
    this.automationSubmissionGuard = canSubmit;
    this.automationBeforeAccept = beforeAccept;
  }
  async guardAutomationAction<A>(
    sessionIds: readonly SessionId[],
    userId: string,
    body: () => Promise<A>
  ): Promise<A> {
    if (!this.operationInbox) throw new Error('AUTOMATION_ADMISSION_UNAVAILABLE');
    return this.operationInbox.guard(
      sessionIds.map((sessionId) => ({
        workspaceId: this.deps.workspaceId,
        sessionId,
        userId,
      })),
      body
    );
  }
  hasBlockedAutomationExecution(_sessionId: SessionId): boolean {
    return !this.operationInbox;
  }
  automationExecutionRelease(sessionId: SessionId, executionId: string, userId: string) {
    return this.operationInbox?.executionRelease(
      { workspaceId: this.deps.workspaceId, sessionId, userId },
      executionId
    );
  }
  automationInputDisposition(
    sessionId: SessionId,
    turnId: string
  ): 'unsubmitted' | 'cancelled' | 'ended' | 'unknown' {
    const inbox = this.operationInbox;
    if (!inbox) return 'unknown';
    if (inbox.inputCanceled(this.deps.workspaceId, sessionId, turnId)) return 'cancelled';
    if (inbox.inputEnded(this.deps.workspaceId, sessionId, turnId)) return 'ended';
    if (
      this.hasBlockedAutomationExecution(sessionId) ||
      this.getExecutionSnapshot(sessionId).hasActiveTurn
    )
      return 'unknown';
    return 'unsubmitted';
  }
  automationInputAccepted(sessionId: SessionId, userId: string, turnId: string): boolean {
    return (
      this.operationInbox?.acceptedAutomationInput(
        { workspaceId: this.deps.workspaceId, sessionId, userId },
        turnId
      ) === true
    );
  }
  async cancelAutomationInput(sessionId: SessionId, turnId: string): Promise<boolean> {
    const runtime = this.turnControl.get(sessionId)?.data;
    if (runtime?.invocation?.sourceTurnId === turnId) {
      const result = await this.cancelSession(
        {
          type: 'session/cancel',
          sessionId,
          turnId: runtime.turnId,
          machineId: this.deps.machineId,
          workspaceId: this.deps.workspaceId,
        },
        { pauseInbox: false, pendingInput: 'preserve', prePromptSession: 'discard' }
      );
      return result.success;
    }
    await this.abandonInboxInput(sessionId, turnId);
    const releaseConflict = this.tryAcquireSessionRewriteConflictLease(sessionId);
    if (!releaseConflict) {
      this.automationCancelRequests.add(automationCancelKey(sessionId, turnId));
      return true;
    }
    try {
      await this.cancelUnstartedAutomationTurn(sessionId, turnId);
    } finally {
      releaseConflict();
    }
    return true;
  }

  /** True once this input drives the session's active runtime turn. */
  automationInputStarted(sessionId: SessionId, turnId: string): boolean {
    return this.turnControl.get(sessionId)?.data.invocation?.sourceTurnId === turnId;
  }
  /** Withdraws one queued input without touching an active runtime that already owns it. */
  async withdrawAutomationInput(sessionId: SessionId, turnId: string): Promise<void> {
    if (this.automationInputStarted(sessionId, turnId)) return;
    await this.operationInbox?.abandonInput(this.deps.workspaceId, sessionId, turnId, true);
  }

  private readonly automationCancelRequests = new Set<string>();

  private async cancelUnstartedAutomationTurn(sessionId: SessionId, turnId: string): Promise<void> {
    this.automationCancelRequests.delete(automationCancelKey(sessionId, turnId));
    const sessionDoc = await this.deps.workspaceDocument.getOrCreateSessionDoc(sessionId);
    const read = await (await createSessionBackend(sessionDoc)).readTurn(turnId);
    if (read.state !== 'ready' || read.turn.role !== 'user') return;
    if (read.turn.status === 'pending' || read.turn.status === 'seen') {
      const outcome = await this.setTerminalUserTurnStatus(
        sessionId,
        sessionDoc,
        turnId,
        'canceled'
      );
      if (outcome) await this.retireInactiveInput(sessionId, turnId, outcome.status);
    } else if (read.turn.status === 'canceled') {
      await this.retireInactiveInput(sessionId, turnId, 'canceled');
    }
  }

  async acceptAutomationInput(args: {
    sessionId: SessionId;
    turnId: string;
    userId: string;
    config: SessionTurnInputConfig;
  }): Promise<boolean> {
    const origin = args.config._lodyAutomation;
    const inbox = this.operationInbox;
    const admission = this.automationAdmission;
    const beforeAccept = this.automationBeforeAccept;
    if (!origin || !inbox || !admission || !(await admission({ ...args, origin }))) return false;
    if (origin.workIntentId && !beforeAccept) return false;
    return inbox.accept(
      {
        workspaceId: this.deps.workspaceId,
        sessionId: args.sessionId,
        userId: args.userId,
        inputId: args.turnId,
        kind: 'automation',
        config: args.config,
      },
      origin.workIntentId && beforeAccept ? () => beforeAccept({ ...args, origin }) : undefined
    );
  }
  private onInboxReleased: ((sessionId: SessionId) => void) | undefined;
  setOperationInbox(
    inbox: OperationInboxLegacy | undefined,
    onReleased?: (sessionId: SessionId) => void,
    notificationWork?: SessionExecutionService['notificationWork']
  ): void {
    this.operationInbox = inbox;
    this.onInboxReleased = onReleased;
    this.notificationWork = notificationWork;
  }
  private async acceptPublishedInput(
    inbox: OperationInboxLegacy,
    doc: SessionDocument,
    input: InboxInput
  ) {
    const backend = await createSessionBackend(doc);
    if (
      !backend.turnSettlement ||
      inbox.inputKind(input, input.inputId) ||
      inbox.inputCanceled(input.workspaceId, input.sessionId, input.inputId)
    )
      return inbox.accept(input);
    const boundary = inbox.stopBoundary(input.sessionId);
    const membership = boundary
      ? await backend.turnSettlement.membershipAt(input.inputId, boundary)
      : 'later';
    return inbox.accept({
      ...input,
      stopObservation: { cancelId: boundary?.cancelId ?? null, membership },
    });
  }
  private stopInputs(
    doc: SessionDocument,
    targetTurnId: string | undefined,
    port = doc.getSessionBackend?.()?.turnSettlement
  ) {
    const ids = doc.stopInputIds();
    const boundary = port?.boundary;
    return boundary ? { ids, boundary, targetTurnId } : ids;
  }

  async acceptInboxHumanInput(args: {
    sessionId: SessionId;
    inputId: string;
    userId: string;
    config: SessionTurnInputConfig;
  }): Promise<void> {
    if (this.operationInbox) {
      const doc = await this.deps.workspaceDocument.getOrCreateSessionDoc(args.sessionId);
      const meta = await doc.getMetaState();
      const read = await (await createSessionBackend(doc)).readTurn(args.inputId);
      if (
        meta?.lastHandledUserMsgId === args.inputId ||
        isMissingHistoryUserTurn(meta, args.inputId) ||
        (read.state === 'ready' &&
          (read.turn.role !== 'user' || isTerminalInputStatus(read.turn.status)))
      ) {
        // A late producer receipt cannot turn Rust's successful answer into a cancellation.
        if (!this.hasRustCompletion(args.sessionId, args.inputId, args.userId))
          await this.abandonInboxInput(args.sessionId, args.inputId);
        return;
      }
      await this.acceptPublishedInput(this.operationInbox, doc, {
        workspaceId: this.deps.workspaceId,
        sessionId: args.sessionId,
        userId: args.userId,
        inputId: args.inputId,
        kind: 'human',
        config: args.config,
      });
    }
  }
  async abandonInboxInput(sessionId: SessionId, inputId: string): Promise<void> {
    await this.operationInbox?.abandonInput(this.deps.workspaceId, sessionId, inputId);
  }
  getPreferredInboxHumanInput(sessionId: SessionId): string | undefined {
    return this.operationInbox?.preferredHumanInput(this.deps.workspaceId, sessionId);
  }
  getInboxInputCancellationReason(sessionId: SessionId, inputId: string): 'user_stop' | undefined {
    return this.operationInbox?.inputCancellationReason(this.deps.workspaceId, sessionId, inputId);
  }

  isInboxInputCanceled(sessionId: SessionId, inputId: string): boolean {
    return this.operationInbox?.inputCanceled(this.deps.workspaceId, sessionId, inputId) ?? false;
  }
  /** True once the input finished or was canceled; begin never admits it again. */
  isInboxInputEnded(sessionId: SessionId, inputId: string): boolean {
    return this.operationInbox?.inputEnded(this.deps.workspaceId, sessionId, inputId) ?? false;
  }
  quiesceInboxExecutions(): void {
    this.shutdownAbort.abort();
    void this.ownBookkeeping(
      'shutdown' as SessionId,
      Effect.runPromise(Scope.close(this.outOfTurnStopScope, Exit.void))
    );
    for (const handle of this.turnControl.values()) {
      const runtime = handle.data;
      // A Turn whose prompt already ended is only finishing bookkeeping: not continued.
      const interruptedByProcessEnd = Boolean(runtime.inboxOwner?.input && runtime.promptInFlight);
      const verdict = Effect.runSync(handle.escalateShutdown(interruptedByProcessEnd));
      if (verdict._tag !== 'Signaled') continue;
      runtime.terminateSessionOnCancel = true;
      runtime.steerWaitController?.abort();
      this.requestAgentCancelInBackground(runtime, 'active');
      this.requestTurnInterrupt(runtime);
    }
  }

  private readonly releaseRecoveryBySession = new Map<SessionId, Promise<boolean>>();

  /** One bounded cleanup attempt; callers never wait for it to admit a successor. */
  requestReleaseRecovery(sessionId: SessionId, retired?: TurnRuntimeState): Promise<boolean> {
    const inFlight = this.releaseRecoveryBySession.get(sessionId);
    if (inFlight) return inFlight;
    const runtime = retired ?? this.turnControl.get(sessionId)?.data;
    if (runtime?.releaseFailure === undefined) {
      return Promise.resolve(false);
    }
    const recovery = (async () => {
      try {
        return await withTimeout(
          this.recoverInboxExecution(sessionId, runtime),
          TURN_BUDGETS.agentCleanupMs,
          'Background execution cleanup timed out'
        )
          .then(() => true)
          .catch((cause: unknown) => {
            this.deps.logger.warn(
              `[${sessionId}] Background execution cleanup incomplete; continuing: ${formatErrorMessage(cause)}`
            );
            return false;
          });
      } finally {
        if (runtime.inboxOwner)
          await this.writeFailedRelease(runtime.inboxOwner).catch((cause: unknown) =>
            this.deps.logger.warn(
              `[${sessionId}] Retired execution release write failed: ${formatErrorMessage(cause)}`
            )
          );
        this.releaseRecoveryBySession.delete(sessionId);
      }
    })();
    this.releaseRecoveryBySession.set(sessionId, recovery);
    this.ownedWork.add(recovery);
    void recovery.then(() => {
      this.ownedWork.delete(recovery);
      daemonLossObserver.changed();
    });
    return recovery;
  }

  async recoverInboxExecution(sessionId: SessionId, retired?: TurnRuntimeState): Promise<void> {
    const runtime = retired ?? this.turnControl.get(sessionId)?.data;
    if (!runtime?.releaseFailure) return;
    if (runtime.inboxOwner) {
      await runtime.inboxOwner.recover(
        async () => {
          const session = runtime.pendingSession
            ? await withTimeout(
                runtime.pendingSession,
                TURN_BUDGETS.agentCleanupMs,
                'Execution acquisition remains owned'
              )
            : runtime.session;
          if (session) runtime.inboxOwner!.register(sessionExecutionResource(session));
        },
        () =>
          withTimeout(
            Promise.allSettled([
              runtime.yieldedFinalization,
              ...(runtime.pendingSteerConfig ?? []),
            ]).then(() => undefined),
            TURN_BUDGETS.agentCleanupMs,
            'Execution finalization remains owned'
          )
      );
    } else if (runtime.session) await runtime.session.terminate(true);
    runtime.releaseFailure = undefined;
    this.releaseParentAdmission(runtime);
  }

  /** Single source of truth for live per-session turn ownership, stop reason, and release signals. */
  private readonly turnControl: TurnRegistry<TurnRuntimeState> =
    Effect.runSync(makeTurnRegistry<TurnRuntimeState>());
  /**
   * The last cleanly released turn per Session. Work its own Agent continues by itself
   * (woken by a background task, a scheduled wake-up or a cron) still acts for this
   * turn's frozen invocation. See `readInvokingRuntime`.
   */
  private readonly releasedTurnBySession = new Map<SessionId, TurnRuntimeState>();
  /** Admission ownership outlives replaceable turn runtime registrations. */
  private readonly liveInboxExecutionIds = new Set<string>();
  /** Start times of recent start retries, shared by every Session this service runs. */
  private readonly startRetryStartedAt: number[] = [];
  /** Quarantined sessions whose ACP startup was degraded; retired once turn and native work end. */
  private readonly quarantinedSessions = new WeakMap<ISession, DegradedAcpStartupReason>();
  private readonly quarantinedRetirementWatchers = new WeakSet<ISession>();
  private readonly rewriteBarrierSessions = new Set<SessionId>();
  private readonly childAdmissions = new Map<SessionId, number>();
  private readonly rewriteConflictLeaseSessions = new Set<SessionId>();
  /** At most one goal action waits per session; a newer action replaces it. */
  private readonly pendingGoalTurnBySession = new Map<SessionId, SessionGoalTurnRequest>();
  private readonly goalTurnWaiterSessions = new Set<SessionId>();
  private readonly handoverFence = makeHandoverWriteFence();
  // Serializes ownership mutations per session so prompt completion and steer application
  // never race the boundary. Infinity cap: pure per-session serialization, matching the old hand-rolled lock.
  private readonly steerMutationQueue = new ConcurrentQueue<SessionId>(Number.POSITIVE_INFINITY);
  private readonly steerStatusQueue = new ConcurrentQueue<SessionId>(Number.POSITIVE_INFINITY);
  // Analytics-only per-turn timing (spec §5b); never read by product logic.
  private readonly turnAnalyticsBySession = new Map<SessionId, TurnAnalyticsState>();
  // Dedupes concurrent ACP capability refreshes: each spawns a CLI subprocess,
  // so a duplicate run doubles process cost and races the final `updateAcpCapabilities` write.
  private readonly providerQuotaRefresh = new ProviderQuotaRefreshCache(
    Date.now,
    (error) => !(error instanceof AcpQuotaCleanupError)
  );
  private readonly providerQuotaUpdates = new Map<AgentConfigId, number>();

  noteProviderRateLimitsUpdate(
    configId: AgentConfigId,
    binding: import('./automation-observations').ProviderBinding | undefined,
    snapshot: import('acp-extension-core').RateLimitsSnapshot
  ): void {
    this.providerQuotaUpdates.set(configId, (this.providerQuotaUpdates.get(configId) ?? 0) + 1);
    if (binding && this.automationObservations)
      void this.automationObservations
        .capacity(binding, snapshot, 'push')
        .catch((cause) =>
          this.deps.logger.warn('Automation capacity observation could not be persisted', cause)
        );
  }

  async refreshProviderRateLimits(
    configId: AgentConfigId
  ): Promise<MachineProviderRateLimitsRefreshResponse> {
    const response = {
      type: 'machine/provider-rate-limits-refresh_response' as const,
      machineId: this.deps.machineId,
      configId,
      success: false,
    };
    const config = await this.deps.workspaceDocument.getAgentConfigForMachineLaunch(
      configId,
      this.deps.machineId
    );
    if (!config) return response;
    if (!isSubscriptionQuotaEligible(config)) return response;
    const capability = await this.deps.workspaceDocument.getAcpCapabilities(
      this.deps.machineId,
      configId
    );
    if (capability?.rateLimits?.query !== true) return response;
    const fingerprint = JSON.stringify(config);
    response.success = await this.providerQuotaRefresh.run(configId, fingerprint, async () => {
      const revision = this.providerQuotaUpdates.get(configId) ?? 0;
      const signal = AbortSignal.timeout(PROVIDER_RATE_LIMITS_REFRESH_MACHINE_BUDGET_MS);
      let managedProfile: ResolvedManagedProfile | undefined;
      try {
        managedProfile = await resolveProfileForProvider(
          { workspaceId: this.deps.workspaceId, machineId: this.deps.machineId },
          config,
          { allowPending: true }
        );
      } catch {
        return false;
      }
      if (managedProfile) {
        if (managedProfile.kind === 'codex-api-key' || !(await isProfileReady(managedProfile))) {
          return false;
        }
      }
      if (config.cliType === 'builtin' && !config.runtimeOverrides) {
        const status = await this.getMachineAcpBinaryStatus({
          type: 'machine/acp-binary-status',
          machineId: this.deps.machineId,
          workspaceId: this.deps.workspaceId,
          agentType: config.agentType,
        });
        if (status.success && status.status !== 'installed') return false;
      }
      const snapshot = await queryLocalAcpRateLimits({
        cliType: config.cliType,
        agentType: config.agentType,
        customAcp: config.customAcp,
        runtimeOverrides: config.runtimeOverrides,
        agentConfigId: config.id,
        magpieGatewayUrl: config.magpieGatewayUrl,
        managedProfile: managedProfile ? toProfileExecution(managedProfile) : undefined,
        env: { ...process.env, ...config.env },
        workdir: process.cwd(),
        signal,
        logger: this.deps.logger,
        terminalEnabled: false,
        terminalManager: {
          createTerminal: async () => {
            throw new Error('Quota query is read-only');
          },
          terminalOutput: async () => {
            throw new Error('Quota query is read-only');
          },
          releaseTerminal: async () => {},
          waitForTerminalExit: async () => ({ exitCode: null, signal: null }),
          killTerminal: async () => {},
        },
        onUpdateMessage: () => {},
        onRequestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
      });
      signal.throwIfAborted();
      // v1 adapters conflate failed reads with empty snapshots. Never clear or mark fresh.
      if (snapshot.rateLimits.length === 0) return false;
      const latest = await this.deps.workspaceDocument.getAgentConfigForMachineLaunch(
        configId,
        this.deps.machineId
      );
      if (!latest || JSON.stringify(latest) !== fingerprint) return false;
      const unchanged = () =>
        (this.providerQuotaUpdates.get(configId) ?? 0) === revision && !signal.aborted;
      await this.deps.workspaceDocument.updateRateLimits(
        this.deps.machineId,
        configId,
        config.agentType,
        snapshot.rateLimits,
        unchanged,
        config,
        {
          awaitSync: {
            reason: 'rate-limit-refresh',
            timeoutMs: PROVIDER_RATE_LIMITS_REFRESH_SYNC_TIMEOUT_MS,
          },
        }
      );
      if (unchanged() && this.automationObservations) {
        await this.automationObservations
          .capacity(
            { bindingId: configId, fingerprint: providerBindingFingerprint(config) },
            snapshot,
            'query'
          )
          .catch((cause) =>
            this.deps.logger.warn('Automation capacity observation could not be persisted', cause)
          );
      }
      return unchanged();
    });
    return response;
  }

  private readonly inFlightAcpRefresh = new Map<string, InFlightAcpRefreshEntry>();
  /**
   * Fingerprint of the launch inputs — env included — behind each capability
   * entry this process wrote. Memory only, on purpose: the entry itself lives in
   * the Machine Flock document, which syncs to the cloud, and even a hash of a
   * token is a credential derivative a low-entropy token can be recovered from.
   * An empty map after restart just means each config probes once.
   */
  private readonly acpCapabilityLaunchInputFingerprints = new Map<AgentConfigId, string>();

  // Coalesce concurrent install requests for the same agent so the user clicking
  // "download" twice (or a refresh racing an install) triggers a single download.
  private readonly inFlightAcpBinaryInstall = new Map<string, InFlightAcpBinaryInstallEntry>();
  private readonly acpAuthenticationManager: AcpAuthenticationManager;

  constructor(private readonly deps: SessionExecutionServiceDeps) {
    this.acpAuthenticationManager = new AcpAuthenticationManager(deps.logger);
  }

  private createPromptHandoffRun(options: {
    turnId: string;
    promptPromise: Promise<unknown>;
  }): PromptHandoffRun {
    return makePromptHandoffRun(options);
  }

  private async awaitPromptHandoffTail(
    runtime: TurnRuntimeState,
    initialRun: PromptHandoffRun
  ): Promise<void> {
    const stopReason = await Effect.runPromise(
      awaitPromptHandoffTailEffect({
        initialRun,
        setActiveRun: (run) => {
          runtime.activePromptRun = run;
        },
        isHandoffVerdictPending: () =>
          Boolean(runtime.pendingHandoffSteerOutcome) && !runtime.cancelRequested,
        onPromptSettledWithoutSuccessor: () => {
          runtime.steerWaitController?.abort();
        },
        resolveTransition: (run, settled) =>
          Effect.tryPromise({
            try: () =>
              this.steerMutationQueue.enqueue(runtime.sessionId, async () => {
                if (
                  this.turnControl.get(runtime.sessionId)?.data !== runtime ||
                  !runtime.promptInFlight
                ) {
                  return { type: 'owner-closed' as const };
                }

                const successor = run.successor;
                if (successor) {
                  run.successor = undefined;
                  return { type: 'successor' as const, run: successor };
                }

                if (settled.type === 'successor') {
                  throw new Error(`Prompt ${run.turnId} signalled handoff without a successor`);
                }

                Effect.runSync(runtime.handle.setPhase('finalizing'));
                runtime.activePromptRun = undefined;
                return { type: 'completed' as const, outcome: settled.outcome };
              }),
            catch: (cause) => cause,
          }),
        drainIfNeeded: () =>
          runtime.session
            ? Effect.tryPromise({
                try: () => this.drainCancelledPrompt(runtime.session!, runtime),
                catch: (cause) => cause,
              })
            : Effect.void,
      })
    );
    if (stopReason !== undefined) runtime.pluginStopReason = stopReason;
  }

  private getAssistantEntryIdForUserTurn(userTurnId: string): string {
    return `assistant:${userTurnId}`;
  }

  private async syncLiveActivitySummary(
    userId: string,
    fields?: Record<string, string | number | boolean | null | undefined>
  ): Promise<void> {
    try {
      await traceAsync(
        this.deps.logger,
        'execution.sync_live_activity_summary',
        { userId, ...fields },
        async () => {
          await this.deps.syncLiveActivitySummary?.(userId);
        }
      );
    } catch (error) {
      this.deps.logger.debug(
        `[live-activity] Failed to sync summary: ${formatErrorMessage(error)}`
      );
    }
  }

  private scheduleLiveActivitySummarySync(
    userId: string,
    fields?: Record<string, string | number | boolean | null | undefined>
  ): void {
    // Prompt hot-path invariant: notification/Live Activity sync is best-effort
    // and must not delay calling the ACP agent prompt.
    void this.syncLiveActivitySummary(userId, fields);
  }

  private async markPromptWorkingEnded(
    sessionId: SessionId,
    sessionDoc: SessionDocument,
    userTurnId: string | undefined
  ): Promise<void> {
    try {
      // Prompt exit is one phase change, shared by both completion paths.
      // Do not pass detail and do not call this per token or chunk.
      // Live Activity sync runs once at turn completion after finalization and
      // completion publication settle (via `onTurnOutcome` or the turn-exit fallback),
      // avoiding duplicate pushes and premature pre-finalization snapshots.
      this.deps.setSessionActivePresencePhase(sessionId, 'finalizing');
      await setTurnIdle(sessionDoc, userTurnId);
    } catch (error) {
      this.deps.logger.warn(
        `[${sessionId}] Failed to mark prompt idle: ${formatErrorMessage(error)}`
      );
    }
  }

  // --- Analytics helpers (spec §5b) -----------------------------------------
  // All side-effect-only: captureCli is a no-op when analytics is disabled and
  // never throws, so call sites do not need to guard.

  private baseSessionAnalyticsProps(
    sessionId: SessionId,
    extra?: { cliType?: AgentConfigCliType; agentType?: string }
  ): Record<string, unknown> {
    return {
      session_id: sessionId,
      workspace_id: this.deps.workspaceId,
      ...(extra?.cliType ? { cli_type: extra.cliType } : {}),
      ...(extra?.agentType ? { agent_type: extra.agentType } : {}),
    };
  }

  /** Record turn start timing for session/turn_failed duration reporting. */
  private recordTurnStarted(
    sessionId: SessionId,
    turnId: string,
    args: {
      dispatchMode: 'start' | 'continue';
      hasReplayPrompt: boolean;
    }
  ): void {
    this.turnAnalyticsBySession.set(sessionId, {
      turnId,
      startedAtMs: getServerNow(),
      dispatchMode: args.dispatchMode,
      hasReplayPrompt: args.hasReplayPrompt,
    });
  }

  private clearTurnStarted(sessionId: SessionId, turnId: string): void {
    if (this.turnAnalyticsBySession.get(sessionId)?.turnId === turnId) {
      this.turnAnalyticsBySession.delete(sessionId);
    }
  }

  /** session/turn_failed (spec §5b, P0). reason = ACP ChatFailedReason. */
  private captureTurnFailed(
    sessionId: SessionId,
    turnId: string | undefined,
    reason: ChatFailedReason,
    isAcpError: boolean
  ): void {
    const analytics = turnId ? this.turnAnalyticsBySession.get(sessionId) : undefined;
    const totalTurnMs =
      analytics && analytics.turnId === turnId ? getServerNow() - analytics.startedAtMs : undefined;
    captureCli(
      'session/turn_failed',
      {
        ...this.baseSessionAnalyticsProps(sessionId),
        ...(turnId ? { turn_id: turnId } : {}),
        chat_failed_reason: reason,
        is_acp_error: isAcpError,
        ...(typeof totalTurnMs === 'number' ? { total_turn_ms: totalTurnMs } : {}),
      },
      { tier: 'A' }
    );
    if (turnId && analytics?.turnId === turnId) {
      this.turnAnalyticsBySession.delete(sessionId);
    }
  }

  getExecutionSnapshot(sessionId: SessionId): SessionExecutionSnapshot {
    const runtime = this.turnControl.get(sessionId)?.data;
    const activeTurnId = runtime?.turnId;
    const hasActiveTurn = typeof activeTurnId === 'string' && activeTurnId.length > 0;
    const pendingSession = this.deps.sessionManager.getPendingSession(sessionId);

    const mountedSession = this.deps.sessionManager.getSession(sessionId);
    return {
      ...(activeTurnId ? { activeTurnId } : {}),
      hasActiveTurn,
      hasBlockingPendingCreate: Boolean(runtime?.pendingSession || (runtime && pendingSession)),
      hasReusableSession: Boolean(mountedSession && !this.quarantinedSessions.has(mountedSession)),
      hasRewriteBarrier: this.rewriteBarrierSessions.has(sessionId),
      ...(runtime?.releaseFailure !== undefined
        ? { releaseBlocked: { reason: describeReleaseFailure(runtime.releaseFailure) } }
        : {}),
    };
  }

  tryAcquireSessionRewriteBarrier(sessionId: SessionId): (() => void) | null {
    if (
      this.rewriteBarrierSessions.has(sessionId) ||
      this.rewriteConflictLeaseSessions.has(sessionId) ||
      this.childAdmissions.has(sessionId)
    ) {
      return null;
    }
    this.rewriteBarrierSessions.add(sessionId);
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      this.rewriteBarrierSessions.delete(sessionId);
    };
  }

  /**
   * Claims a short operation that must not overlap a durable history rewrite:
   * visible-turn ownership, acknowledged steer transfer, stale repair, or queue promotion.
   */
  tryAcquireSessionRewriteConflictLease(sessionId: SessionId): (() => void) | null {
    if (
      this.rewriteBarrierSessions.has(sessionId) ||
      this.rewriteConflictLeaseSessions.has(sessionId)
    ) {
      return null;
    }
    this.rewriteConflictLeaseSessions.add(sessionId);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.rewriteConflictLeaseSessions.delete(sessionId);
    };
  }

  async waitForTurnRelease(sessionId: SessionId, turnId: string): Promise<void> {
    await Effect.runPromise(this.turnControl.awaitRelease(sessionId, turnId));
  }

  getActiveTurnIds(): Array<{ sessionId: SessionId; turnId: string }> {
    return this.turnControl
      .values()
      .map((handle) => ({ sessionId: handle.sessionId, turnId: handle.turnId }));
  }

  /**
   * Run a goal action against a session.
   *
   * Status-only actions go out-of-band when the agent advertises that: an
   * active goal holds this session's only prompt slot open across the agent's
   * own continuations, so a pause that waited for a free slot would wait for
   * the thing it is trying to stop. Everything else runs inside a Lody-owned
   * turn, and if a turn is already running the action waits for that turn
   * instead of being dropped — the caller gets `queued`, not a dead button.
   */
  async controlSessionGoal(options: {
    sessionId: SessionId;
    action: SessionGoalAction;
    objective?: string;
    userId: string;
    userName: string;
    userEmail: string;
  }): Promise<SessionGoalResponse> {
    const { sessionId, action } = options;
    const respond = (
      disposition: SessionGoalResponse['disposition'],
      error?: string
    ): SessionGoalResponse => ({
      type: 'session/goal_response',
      sessionId,
      action,
      accepted: disposition === 'applied' || disposition === 'queued',
      disposition,
      ...(error ? { error } : {}),
    });

    const agentClient = this.deps.sessionManager.getSession(sessionId)?.agentClient;
    if (agentClient) {
      const transport = agentClient.resolveGoalActionTransport(action);
      if (transport === null) {
        return respond('unsupported', `Agent does not support goal ${action}`);
      }
      if (transport === 'request') {
        // A later Pause/Clear supersedes work that has not reached the provider.
        this.pendingGoalTurnBySession.delete(sessionId);
        try {
          await agentClient.controlGoal(action);
          return respond('applied');
        } catch (error) {
          this.deps.logger.warn(
            `[${sessionId}] Goal ${action} control request failed: ${formatErrorMessage(error)}`
          );
          return respond('error', formatErrorMessage(error));
        }
      }
    }

    // No live agent, or an action that needs a turn: the turn boots the session
    // when necessary and lets the agent client pick its transport at prompt time.
    const control: GoalPromptControl = {
      action,
      ...(options.objective ? { objective: options.objective } : {}),
    };
    const request: SessionGoalTurnRequest = {
      sessionId,
      control,
      userId: options.userId,
      userName: options.userName,
      userEmail: options.userEmail,
    };
    // Acceptance is not prompt completion (or even a claim of turn ownership).
    // The worker reports startup failures through the session's existing history.
    this.queueGoalTurn(request);
    return respond('queued');
  }

  /**
   * Hold one goal action per session until the running turn releases the prompt.
   *
   * A newer action replaces an older one: the user's latest intent is the only
   * one worth running, and running a stale pause after a resume would undo it.
   */
  private queueGoalTurn(request: SessionGoalTurnRequest): void {
    const { sessionId } = request;
    this.pendingGoalTurnBySession.set(sessionId, request);
    if (this.goalTurnWaiterSessions.has(sessionId)) {
      return;
    }
    this.goalTurnWaiterSessions.add(sessionId);
    void (async () => {
      for (;;) {
        const pending = this.pendingGoalTurnBySession.get(sessionId);
        if (!pending) return;
        const snapshot = this.getExecutionSnapshot(sessionId);
        if (snapshot.hasActiveTurn && snapshot.activeTurnId) {
          await this.waitForTurnRelease(sessionId, snapshot.activeTurnId);
          continue;
        }
        try {
          const claimed = await this.startGoalTurn(pending);
          if (this.pendingGoalTurnBySession.get(sessionId) !== pending) continue;
          // Another dispatch may win while metadata is loading. Retain the
          // accepted request and wait for its owner instead of reporting success.
          if (!claimed && this.getExecutionSnapshot(sessionId).hasActiveTurn) continue;
          if (!claimed) throw new Error('Goal turn could not acquire session ownership');
          this.pendingGoalTurnBySession.delete(sessionId);
          // A claimed turn that never submitted its prompt already records its
          // startup/cancellation outcome through the ordinary turn lifecycle.
        } catch (error) {
          if (this.pendingGoalTurnBySession.get(sessionId) !== pending) continue;
          this.pendingGoalTurnBySession.delete(sessionId);
          const sessionDoc = await this.deps.workspaceDocument.getOrCreateSessionDoc(sessionId);
          await this.deps.recordChatFailure(
            sessionDoc,
            'turn_pre_prompt_failed',
            `Goal ${pending.control.action} failed: ${formatErrorMessage(error)}`
          );
        }
      }
    })()
      .catch((error: unknown) => {
        this.deps.logger.error(
          `[${sessionId}] Failed to report queued goal failure: ${formatErrorMessage(error)}`
        );
      })
      .finally(() => {
        this.goalTurnWaiterSessions.delete(sessionId);
        const pending = this.pendingGoalTurnBySession.get(sessionId);
        if (pending) this.queueGoalTurn(pending);
      });
  }

  private async startGoalTurn(request: SessionGoalTurnRequest): Promise<boolean> {
    const { sessionId, control } = request;
    const sessionDoc = await this.deps.workspaceDocument.getOrCreateSessionDoc(sessionId);
    const meta = await sessionDoc.getMetaState();
    if (!meta) {
      throw new Error(`Session ${sessionId} has no metadata`);
    }
    if (meta.isArchived) {
      throw new Error(`Session ${sessionId} is archived`);
    }
    if (!meta.cliType || !meta.agentType) {
      throw new Error(`Session ${sessionId} has no agent configuration`);
    }
    const resumeAcpSessionId = resolveDispatchAcpSessionId(meta);
    let claimed = false;
    await this.continueSession(
      {
        type: 'session/chat',
        sessionId,
        machineId: this.deps.machineId,
        workspaceId: this.deps.workspaceId,
        ...(meta.project ? { project: meta.project } : {}),
        acpSessionConfig: {
          // Fallback blocks only: the agent replaces them when the action
          // schedules its own continuation. The run configuration is
          // deliberately absent so a goal turn cannot change model or mode.
          prompt: 'Continue working toward the active goal.',
          cliType: meta.cliType,
          agentType: meta.agentType,
          ...(resumeAcpSessionId ? { resume: resumeAcpSessionId } : {}),
        },
        // A goal turn owns an assistant entry but no user message, so this id
        // is provenance only and never becomes a dispatch pointer.
        userTurnId: `goal:${control.action}:${randomUUID()}`,
        userId: request.userId,
        userName: request.userName,
        userEmail: request.userEmail,
      },
      {
        dispatchSource: 'goal',
        notificationAudience: { kind: 'user' },
        goalControl: control,
        onTurnClaimed: async () => {
          claimed = this.pendingGoalTurnBySession.get(sessionId) === request;
          return claimed;
        },
        onTurnStarted: async () => {
          if (this.pendingGoalTurnBySession.get(sessionId) !== request) {
            await this.handleTurnError(sessionId, sessionDoc);
            return false;
          }
          this.pendingGoalTurnBySession.delete(sessionId);
          return true;
        },
      }
    );
    return claimed;
  }

  async steerSession(options: {
    sessionId: SessionId;
    expectedTurnId: string;
    userTurnId: string;
    userId: string;
    timestamp: string;
    inputConfig: SessionTurnInputConfig;
  }): Promise<SessionSteerResponse> {
    const result = await this.steerMutationQueue.enqueue<
      SessionSteerResponse | { response: Promise<SessionSteerResponse> }
    >(options.sessionId, async () => {
      const releaseConflict = this.tryAcquireSessionRewriteConflictLease(options.sessionId);
      if (!releaseConflict) {
        // A rewrite (not user Stop) owns the session. Keep the steer in
        // pending_apply; promoting it here would turn Edit & Resend or cleanup
        // cancellation into a fresh user send.
        return {
          type: 'session/steer_response',
          sessionId: options.sessionId,
          userTurnId: options.userTurnId,
          applied: false,
          disposition: 'busy',
          error: 'The session history is being replaced.',
        };
      }
      try {
        return await this.steerSessionLocked(options);
      } finally {
        releaseConflict();
      }
    });
    return 'response' in result ? await result.response : result;
  }

  private async steerSessionLocked(options: {
    sessionId: SessionId;
    expectedTurnId: string;
    userTurnId: string;
    userId: string;
    timestamp: string;
    inputConfig: SessionTurnInputConfig;
  }): Promise<SessionSteerResponse | { response: Promise<SessionSteerResponse> }> {
    let preparedDoc: SessionDocument | undefined;
    const reject = (
      disposition: Exclude<SessionSteerResponse['disposition'], 'applied'>,
      error?: string
    ): SessionSteerResponse => ({
      type: 'session/steer_response',
      sessionId: options.sessionId,
      userTurnId: options.userTurnId,
      applied: false,
      recoveryOwned: true,
      disposition,
      ...(error ? { error } : {}),
    });
    /**
     * The agent never took this prompt, so the user turn is still ours to run.
     * Only for rejections that provably happened before (or instead of) provider
     * submission — after submission the provider may already have committed the
     * steer, and re-sending would duplicate it.
     */
    const rejectAndPromote = async (
      disposition: Exclude<SessionSteerResponse['disposition'], 'applied'>,
      error?: string
    ): Promise<SessionSteerResponse> => {
      try {
        await this.requeueUndeliveredSteer(
          options.sessionId,
          options.userTurnId,
          options.expectedTurnId,
          preparedDoc
        );
      } catch (promotionError) {
        // Delivery is known even when its recovery write fails. Do not let the
        // provider-submission catch below reclassify it as delivery-unknown.
        return reject('promotion-failed', formatErrorMessage(promotionError));
      }
      return reject(disposition, error);
    };
    const preserveUndeliveredSteer = async (): Promise<void> => {
      await this.updateSteerTurnStatus(options.sessionId, options.userTurnId, undefined, {
        ...(preparedDoc ? { sessionDoc: preparedDoc } : {}),
        operation: {
          operationId: getSteerOperationId(options.userTurnId),
          userTurnId: options.userTurnId,
          expectedTurnId: options.expectedTurnId,
          cancellationPolicy: 'preserve',
          phase: 'settled',
          delivery: 'not_applied',
          status: 'pending',
          updatedAt: Date.now(),
        },
      });
    };
    const preserveAndReject = async (): Promise<SessionSteerResponse> => {
      try {
        await preserveUndeliveredSteer();
        return reject(
          'stale-turn',
          'The target turn was cancelled without promoting pending input'
        );
      } catch (error) {
        return reject('error', formatErrorMessage(error));
      }
    };
    // Resolve cancellation and ownership fences before opening the session doc.
    // A steer canceled before any provider work has started must remain
    // `pending_apply`; opening the doc here would make the recovery path rewrite
    // it to `pending` and turn a canceled steer into an ordinary follow-up.
    const runtime = this.turnControl.get(options.sessionId)?.data;
    if (!runtime || !runtime.session) {
      return await rejectAndPromote('no-active-turn');
    }
    if (runtime.turnId !== options.expectedTurnId) {
      return await rejectAndPromote('stale-turn');
    }
    if (runtime.cancelRequested) {
      return runtime.pendingInputOnCancel === 'promote'
        ? await rejectAndPromote('no-active-turn')
        : await preserveAndReject();
    }
    if (!runtime.promptInFlight) {
      return await rejectAndPromote('no-active-turn');
    }
    if (runtime.userTurnId === options.userTurnId) {
      return {
        type: 'session/steer_response',
        sessionId: options.sessionId,
        userTurnId: options.userTurnId,
        applied: true,
        disposition: 'applied',
      };
    }
    const waitController = (runtime.steerWaitController ??= new AbortController());
    const wait = <T>(work: Promise<T>) => waitForSteer(work, waitController.signal);
    type ProviderSubmissionRejection =
      | 'stale-turn'
      | 'no-active-turn'
      | 'preserve'
      | 'owner-transition';
    const getProviderSubmissionRejection = (
      expectedPromptRun?: PromptHandoffRun
    ): ProviderSubmissionRejection | null => {
      if (
        this.turnControl.get(options.sessionId)?.data !== runtime ||
        runtime.turnId !== options.expectedTurnId
      ) {
        return 'stale-turn';
      }
      if (runtime.cancelRequested) {
        return runtime.pendingInputOnCancel === 'promote' ? 'no-active-turn' : 'preserve';
      }
      // No provider request has been submitted yet, so this guide is still
      // ours to run as an ordinary follow-up turn.
      if (!runtime.promptInFlight) {
        return 'no-active-turn';
      }
      if (expectedPromptRun !== undefined && runtime.activePromptRun !== expectedPromptRun) {
        return 'owner-transition';
      }
      return null;
    };
    const resolveProviderSubmissionRejection = async (
      rejection: ProviderSubmissionRejection
    ): Promise<SessionSteerResponse> => {
      if (rejection === 'stale-turn') {
        return await rejectAndPromote('stale-turn');
      }
      if (rejection === 'preserve') {
        return await preserveAndReject();
      }
      if (rejection === 'owner-transition') {
        return await rejectAndPromote(
          'busy',
          'Prompt owner is transitioning between logical turns'
        );
      }
      return await rejectAndPromote('no-active-turn');
    };
    const rejectBeforeProviderSubmission = async (
      expectedPromptRun?: PromptHandoffRun
    ): Promise<SessionSteerResponse | null> => {
      const rejection = getProviderSubmissionRejection(expectedPromptRun);
      if (rejection === null) return null;
      return await resolveProviderSubmissionRejection(rejection);
    };
    try {
      preparedDoc = await wait(
        this.deps.workspaceDocument.getOrCreateSessionDoc(options.sessionId)
      );
      const backend = await wait(createSessionBackend(preparedDoc));
      const previousOperation = await backend.getSteerOperationRecord(
        getSteerOperationId(options.userTurnId)
      );
      if (previousOperation && previousOperation.phase !== 'prepared') {
        if (previousOperation.delivery === 'applied') {
          return {
            type: 'session/steer_response',
            sessionId: options.sessionId,
            userTurnId: options.userTurnId,
            applied: true,
            disposition: 'applied',
          };
        }
        if (
          previousOperation.delivery === 'not_applied' ||
          previousOperation.delivery === 'not_submitted'
        ) {
          if (
            previousOperation.delivery === 'not_applied' &&
            previousOperation.status === 'pending' &&
            previousOperation.cancellationPolicy === 'promote'
          ) {
            await this.updateSteerTurnStatus(options.sessionId, options.userTurnId, 'pending', {
              sessionDoc: preparedDoc,
              expectedTurnId: previousOperation.expectedTurnId,
              cancellationPolicy: previousOperation.cancellationPolicy,
              phase: 'settled',
              delivery: 'not_applied',
            });
          }
          if (previousOperation.cancellationPolicy === 'preserve') {
            return reject(
              'stale-turn',
              'The target turn was cancelled without promoting pending input'
            );
          }
          await this.reconcileSteerHistory(options.sessionId, preparedDoc);
          return reject('no-active-turn');
        }
        return reject('delivery-unknown', 'This steer operation already has an unknown outcome.');
      }
      // The bounded delivery ledger can evict an older edge. Its absence
      // cannot reopen an input the execution owner already retired.
      if (this.isInboxInputEnded(options.sessionId, options.userTurnId))
        return reject('stale-turn');
      if (previousOperation && previousOperation.expectedTurnId !== options.expectedTurnId) {
        return reject('stale-turn', 'The steer operation id was reused for another turn.');
      }
      if (
        previousOperation &&
        (previousOperation.delivery !== 'not_submitted' ||
          previousOperation.status !== 'processing')
      ) {
        return reject(
          'delivery-unknown',
          'This steer operation has an inconsistent prepared state.'
        );
      }
    } catch (error) {
      if (error instanceof SteerWaitEnded) {
        if (runtime.cancelRequested) {
          return runtime.pendingInputOnCancel === 'promote'
            ? await rejectAndPromote('no-active-turn')
            : await preserveAndReject();
        }
        // The prompt completed while the steer was still preparing. The
        // handoff queue may not have published `promptInFlight = false` yet,
        // so this local wait ending is itself the proof that the target turn
        // is no longer accepting the steer.
        return await rejectAndPromote('no-active-turn');
      }
      return reject('error', formatErrorMessage(error));
    }
    const { agentClient, acpSessionId } = runtime.session;
    const steerCapability = agentClient?.getAcknowledgedSteerCapability();
    if (!agentClient || !acpSessionId || !steerCapability) {
      return await rejectAndPromote('unsupported');
    }
    if (this.deps.sessionManager.hasTurnScopedPluginTools?.(runtime.session)) {
      return await rejectAndPromote('unsupported', 'Turn-scoped plugin tools require a new turn.');
    }
    if (steerCapability.configPolicy === 'active') {
      const mismatch = agentClient.findSteerConfigMismatch(
        options.inputConfig,
        runtime.invocation?.inputConfig
      );
      if (mismatch) {
        return await rejectAndPromote(
          'unsupported',
          `Active turn configuration differs: ${mismatch}`
        );
      }
    }
    // Everything up to `steerPrompt` returning is provably undelivered; after
    // that only the agent's own inject-or-refuse verdict can say so.
    let providerSubmissionStarted = false;
    let providerApplicationConfirmed = false;
    try {
      const sessionDoc =
        preparedDoc ??
        (await wait(this.deps.workspaceDocument.getOrCreateSessionDoc(options.sessionId)));
      preparedDoc = sessionDoc;
      if (
        isAgentIdentityDifferent({
          base: runtime.session.getAgentIdentity?.(),
          candidate: options.inputConfig,
        })
      ) {
        return (
          (await rejectBeforeProviderSubmission()) ??
          (await rejectAndPromote(
            'unsupported',
            'The agent changed, so this message needs a new turn.'
          ))
        );
      }
      if (
        await wait(
          this.hasMcpConfigurationChanged(runtime.session, options.inputConfig, options.userId)
        )
      ) {
        return (
          (await rejectBeforeProviderSubmission()) ??
          (await rejectAndPromote(
            'unsupported',
            'The MCP selection or configuration changed, so this message needs a new turn.'
          ))
        );
      }
      const queuedRejection = await rejectBeforeProviderSubmission();
      if (queuedRejection) return queuedRejection;
      const inputBlocks = resolveSessionExecutionInputBlocks(options.inputConfig);
      const authoredInputBlocks = normalizeSessionInputBlocks(options.inputConfig.inputBlocks, '');
      const promptBlocks = await wait(
        this.deps.buildAcpPromptBlocks({
          requesterUserId: options.userId,
          workspaceId: this.deps.workspaceId,
          sessionId: options.sessionId,
          userTurnId: options.userTurnId,
          inputBlocks,
          authoredInputBlocks,
          issuePRMentions: options.inputConfig.issuePRMentions,
        })
      );
      const preConfigRejection = await rejectBeforeProviderSubmission();
      if (preConfigRejection) {
        return preConfigRejection;
      }
      const operationId = getSteerOperationId(options.userTurnId);
      await this.updateSteerTurnStatus(options.sessionId, options.userTurnId, 'processing', {
        sessionDoc,
        expectedTurnId: options.expectedTurnId,
        projectStatus: false,
        operation: {
          operationId,
          userTurnId: options.userTurnId,
          expectedTurnId: options.expectedTurnId,
          cancellationPolicy: runtime.cancelRequested ? runtime.pendingInputOnCancel : 'promote',
          phase: 'prepared',
          delivery: 'not_submitted',
          status: 'processing',
          updatedAt: Date.now(),
        },
      });
      let publishSteerConfigEffects: (() => void) | undefined;
      if (steerCapability.configPolicy === 'apply') {
        const configuring = this.deps.applyAcpModeAndModel(runtime.session, options.inputConfig, {
          sessionDoc,
          basedOnUserTurnId: options.userTurnId,
          signal: waitController.signal,
          deferPublish: true,
        });
        const pending = (runtime.pendingSteerConfig ??= new Set());
        const tracked = configuring.then(
          () => undefined,
          () => undefined
        );
        pending.add(tracked);
        void tracked.finally(() => {
          pending.delete(tracked);
        });
        const publish = await wait(configuring);
        const postConfigRejection = await rejectBeforeProviderSubmission();
        if (postConfigRejection) {
          return postConfigRejection;
        }
        const postApplyMismatch =
          typeof agentClient.findSteerConfigMismatch === 'function'
            ? agentClient.findSteerConfigMismatch(
                options.inputConfig,
                runtime.invocation?.inputConfig
              )
            : null;
        if (postApplyMismatch) {
          return await rejectAndPromote(
            'unsupported',
            `Active turn configuration differs: ${postApplyMismatch}`
          );
        }
        publishSteerConfigEffects = publish ?? undefined;
      }

      await wait(
        this.deps.sessionManager.validateSessionCredentials(runtime.session, options.userId)
      );
      const preSubmitRejection = await rejectBeforeProviderSubmission();
      if (preSubmitRejection) {
        return preSubmitRejection;
      }
      const ownedPromptRun = runtime.activePromptRun;
      if (!ownedPromptRun || ownedPromptRun.turnId !== runtime.turnId) {
        return await rejectAndPromote(
          'busy',
          'Prompt owner is transitioning between logical turns'
        );
      }
      if (runtime.cancelRequested) {
        return runtime.pendingInputOnCancel === 'promote'
          ? await rejectAndPromote(
              'busy',
              'Prompt owner is cancelling or transitioning between logical turns'
            )
          : await preserveAndReject();
      }

      const previousTurnId = runtime.turnId;
      const previousUserTurnId = runtime.userTurnId;
      await this.updateSteerTurnStatus(options.sessionId, options.userTurnId, 'processing', {
        sessionDoc,
        expectedTurnId: options.expectedTurnId,
        projectStatus: false,
        phase: 'submitted',
        delivery: 'unknown',
      });
      // The durable submission marker is asynchronous. Stop can win while that
      // write is in flight, and the wait wrapper cannot abort this particular
      // operation. Re-check ownership immediately before handing the steer to
      // the provider so a canceled input is never submitted after the marker.
      // Keep this final read synchronous: once it passes there must be no
      // suspension point before `steerPrompt`, or Stop could win in between
      // the fence and the provider call.
      const postStatusRejection = getProviderSubmissionRejection(ownedPromptRun);
      if (postStatusRejection !== null) {
        return await resolveProviderSubmissionRejection(postStatusRejection);
      }
      const startSteer = () => {
        providerSubmissionStarted = true;
        return agentClient.steerPrompt(acpSessionId, promptBlocks);
      };
      const steerRun =
        runtime.inboxOwner?.input && this.operationInbox
          ? (await runtime.inboxOwner!.steer(startSteer)).value
          : startSteer();
      if (steerCapability.upstreamTurn === 'handoff') {
        const pendingOutcome = steerRun.outcome;
        runtime.pendingHandoffSteerOutcome = pendingOutcome;
        const clear = () => {
          if (runtime.pendingHandoffSteerOutcome === pendingOutcome) {
            runtime.pendingHandoffSteerOutcome = undefined;
          }
        };
        void pendingOutcome.then(clear, clear);
      }
      let steerOutcome: SteerOutcomeResult;
      try {
        steerOutcome = await wait(steerRun.outcome);
      } catch (error) {
        if (!(error instanceof SteerWaitEnded)) throw error;
        // The raw request still owns its delivery verdict. It no longer owns
        // this queue/lease, and can only settle this exact user input.
        const response = steerRun.outcome
          .then(async (outcome) => {
            providerApplicationConfirmed = outcome.outcome === 'applied';
            try {
              if (outcome.outcome === 'not-applied') {
                if (!runtime.cancelRequested || runtime.pendingInputOnCancel === 'promote') {
                  return await rejectAndPromote(
                    'no-active-turn',
                    formatErrorMessage(outcome.error)
                  );
                }
              } else {
                await this.setSteerHistoryStatus(
                  options.sessionId,
                  sessionDoc,
                  options.userTurnId,
                  outcome.outcome === 'unknown'
                    ? 'delivery_unknown'
                    : runtime.cancelRequested
                      ? 'canceled'
                      : 'handled',
                  outcome.outcome === 'applied' ? 'applied' : 'unknown'
                );
                if (outcome.outcome === 'unknown')
                  return reject('delivery-unknown', formatErrorMessage(outcome.error));
              }
              return reject(
                'stale-turn',
                'The target turn ended before steer ownership could transfer'
              );
            } finally {
              if (outcome.outcome === 'applied') outcome.application.release();
            }
          })
          .catch((failure: unknown) => {
            this.deps.logger.error(
              `[${options.sessionId}] Failed to settle stopped steer ${options.userTurnId}: ${formatErrorMessage(failure)}`
            );
            return reject(
              providerApplicationConfirmed ? 'error' : 'delivery-unknown',
              formatErrorMessage(failure)
            );
          });
        return { response };
      }
      if (steerOutcome.outcome === 'not-applied') {
        if (!runtime.cancelRequested || runtime.pendingInputOnCancel === 'promote') {
          return await rejectAndPromote('no-active-turn', formatErrorMessage(steerOutcome.error));
        }
        return await preserveAndReject();
      }
      if (steerOutcome.outcome === 'unknown') {
        await this.setSteerHistoryStatus(
          options.sessionId,
          sessionDoc,
          options.userTurnId,
          'delivery_unknown'
        );
        return reject('delivery-unknown', formatErrorMessage(steerOutcome.error));
      }
      const { application } = steerOutcome;
      providerApplicationConfirmed = true;
      try {
        await this.updateSteerTurnStatus(options.sessionId, options.userTurnId, 'processing', {
          sessionDoc,
          expectedTurnId: options.expectedTurnId,
          phase: 'submitted',
          delivery: 'applied',
        });
        if (
          runtime.cancelRequested ||
          this.turnControl.get(options.sessionId)?.data !== runtime ||
          !runtime.promptInFlight ||
          runtime.turnId !== previousTurnId ||
          runtime.activePromptRun !== ownedPromptRun
        ) {
          // Provider acceptance forbids replay; Stop keeps the source cancellation owner.
          await this.setSteerHistoryStatus(
            options.sessionId,
            sessionDoc,
            options.userTurnId,
            runtime.cancelRequested ? 'canceled' : 'handled'
          );
          return reject(
            'stale-turn',
            'Steer application arrived after cancellation or ownership changed'
          );
        }

        // The provider has accepted this steer and may execute tools before
        // history/finalization catches up. Switch causal identity first.
        publishSteerConfigEffects?.();
        const previousInputConfig = runtime.invocation?.inputConfig;
        const effectiveSteerInputConfig: SessionTurnInputConfig = {
          ...options.inputConfig,
          ...(options.inputConfig.modelId === undefined &&
          previousInputConfig?.modelId !== undefined
            ? { modelId: previousInputConfig.modelId }
            : {}),
          ...(options.inputConfig.modeId === undefined && previousInputConfig?.modeId !== undefined
            ? { modeId: previousInputConfig.modeId }
            : {}),
          ...(options.inputConfig.configOptionValues === undefined &&
          previousInputConfig?.configOptionValues !== undefined
            ? { configOptionValues: previousInputConfig.configOptionValues }
            : {}),
        };
        const switchInvocation = () => {
          runtime.notificationOutcome = undefined;
          // A steered input carries no verified principal of its own here.
          runtime.encryptedPrincipal = undefined;
          runtime.encryptedOrigin = undefined;
          runtime.invocation = {
            sourceTurnId: options.userTurnId,
            requesterUserId: options.userId,
            inputConfig: effectiveSteerInputConfig,
          };
        };
        // Prepare identity only. Opening a reply changes the ACP output target
        // and must wait for the previous reply's flush outside admission.
        const prior = runtime.settlement;
        const nextBinding = prior && {
          ...prior.binding,
          inputId: options.userTurnId,
          assistantId: this.getAssistantEntryIdForUserTurn(options.userTurnId),
        };
        if (runtime.inboxOwner?.input && this.operationInbox) {
          const next: InboxInput = {
            ...runtime.inboxOwner?.input,
            userId: options.userId,
            inputId: options.userTurnId,
            kind:
              this.operationInbox?.inputKind(
                {
                  workspaceId: this.deps.workspaceId,
                  sessionId: options.sessionId,
                  userId: options.userId,
                },
                options.userTurnId
              ) ?? 'task',
            config: effectiveSteerInputConfig,
          };
          if (nextBinding) runtime.publishingHandoff = Deferred.makeUnsafe<void>();
          try {
            await runtime.inboxOwner.adopt(next, switchInvocation, nextBinding);
          } catch (cause) {
            switchInvocation();
            throw cause;
          }
        } else switchInvocation();
        // Provider acceptance hands the original dispatch forward. A later
        // user-owned steer turn must not cancel or reopen that responsibility.

        try {
          await this.finalizeYieldedTurnOutput(
            runtime,
            options.sessionId,
            previousTurnId,
            options.userTurnId
          );
        } catch (error) {
          this.deps.logger.error(
            `[${options.sessionId}] Failed to seal applied steer source ${previousTurnId}: ${formatErrorMessage(error)}`
          );
        }
        try {
          await this.transitionDispatchOwnership({
            sessionId: options.sessionId,
            sessionDoc,
            previousUserTurnId,
            nextUserTurnId: options.userTurnId,
          });
        } catch (error) {
          this.deps.logger.error(
            `[${options.sessionId}] Failed to persist applied steer ownership for ${options.userTurnId}: ${formatErrorMessage(error)}`
          );
        }
        const nextTurnId = this.deps.beginConversationTurn(options.sessionId, options.userTurnId, {
          dispatchSource: 'rpc',
          sessionDoc,
        });
        // Advance the live handle synchronously with beginConversationTurn so a Stop
        // arriving during createAssistantEntryForTurn matches this exact handle.
        Effect.runSync(runtime.handle.advanceTurn(nextTurnId));
        runtime.workspaceFinalizationDeadlineMs = undefined;
        runtime.userTurnId = options.userTurnId;
        runtime.settlement =
          prior && nextBinding ? { port: prior.port, binding: nextBinding } : undefined;
        try {
          await this.deps.createAssistantEntryForTurn(
            options.sessionId,
            sessionDoc,
            nextTurnId,
            agentClient.currentModel,
            options.userTurnId
          );
        } catch (error) {
          this.deps.logger.error(
            `[${options.sessionId}] Failed to create assistant entry for applied steer ${nextTurnId}: ${formatErrorMessage(error)}`
          );
        }
        this.deps.activateConversationTurnForACPUpdates(options.sessionId, nextTurnId);
        const nextPromptRun = this.createPromptHandoffRun({
          turnId: nextTurnId,
          promptPromise: steerRun.completion,
        });
        void ownedPromptRun.promptOutcome.then((outcome) => {
          if (outcome.status === 'rejected') {
            this.deps.logger.debug(
              `[${options.sessionId}] Yielded prompt ${ownedPromptRun.turnId} failed after ownership moved forward: ${formatErrorMessage(outcome.error)}`
            );
          }
        });
        ownedPromptRun.successor = nextPromptRun;
        runtime.activePromptRun = nextPromptRun;
        if (!runtime.cancelRequested) runtime.steerWaitController = new AbortController();
        ownedPromptRun.signalSuccessor();
        return {
          type: 'session/steer_response',
          sessionId: options.sessionId,
          userTurnId: options.userTurnId,
          applied: true,
          disposition: 'applied',
        };
      } catch (cause) {
        // The agent may already be acting on this input. Any local failure
        // before handoff, including recording the ACK, must stop that same
        // prompt before its application lease is released.
        if (
          !runtime.cancelRequested &&
          this.turnControl.get(options.sessionId)?.data === runtime &&
          runtime.promptInFlight &&
          runtime.activePromptRun === ownedPromptRun
        ) {
          runtime.releaseFailure = cause;
          Effect.runSync(
            runtime.handle.stopAnyTurn({ _tag: 'InternalAbort', pendingInput: 'preserve' })
          );
          runtime.steerWaitController?.abort();
          this.requestAgentCancelInBackground(runtime, 'active');
          this.requestTurnInterrupt(runtime);
        }
        throw cause;
      } finally {
        const publication = runtime.publishingHandoff;
        if (publication) {
          runtime.publishingHandoff = undefined;
          Deferred.doneUnsafe(publication, Exit.void);
        }
        application.release();
      }
    } catch (error) {
      if (providerSubmissionStarted) {
        try {
          if (preparedDoc)
            await this.setSteerHistoryStatus(
              options.sessionId,
              preparedDoc,
              options.userTurnId,
              providerApplicationConfirmed
                ? runtime.cancelRequested
                  ? 'canceled'
                  : 'failed'
                : 'delivery_unknown',
              providerApplicationConfirmed ? 'applied' : undefined
            );
        } catch (projectionError) {
          this.deps.logger.error(
            `[${options.sessionId}] Failed to project steer ${options.userTurnId}: ${formatErrorMessage(projectionError)}`
          );
        }
        return reject(
          providerApplicationConfirmed ? 'error' : 'delivery-unknown',
          formatErrorMessage(error)
        );
      }
      if (runtime.cancelRequested && runtime.pendingInputOnCancel !== 'promote') {
        return await preserveAndReject();
      }
      // Failures before `steerPrompt` returns are local and therefore
      // provably unsubmitted. Provider-side ambiguity is represented only by
      // `SteerOutcome` above.
      return await rejectAndPromote('error', formatErrorMessage(error));
    }
  }

  /**
   * Re-route a steer the agent never accepted into ordinary dispatch, so it runs
   * as the next message once the active turn ends — the same treatment a queued
   * message gets. Without this it would sit in `pending_apply`, which dispatch
   * skips, and never run at all.
   *
   * Publish an execution-owned activation, never rewind the producer's pointer.
   * The watcher can project this result even when history arrives after the RPC.
   */
  private async requeueUndeliveredSteer(
    sessionId: SessionId,
    userTurnId: string,
    expectedTurnId: string,
    sessionDoc?: SessionDocument
  ): Promise<void> {
    try {
      // Guards against a late duplicate steer request resurrecting a turn that
      // already ran: it is running now, it finished here, or it finished before
      // its history entry ever synced.
      if (
        this.getActiveUserTurnId(sessionId) === userTurnId ||
        this.getTerminalUserTurnStatusWithoutEntry(sessionId, userTurnId) !== undefined
      ) {
        return;
      }
      const meta = await this.getSessionMeta(sessionId);
      if (
        meta?.lastHandledUserMsgId === userTurnId ||
        appliedSteer(meta, userTurnId) ||
        this.isInboxInputEnded(sessionId, userTurnId)
      )
        return;
      if (sessionDoc && !(await this.markSteerTurnPending(sessionDoc, userTurnId))) {
        return;
      }
      await this.updateSteerTurnStatus(sessionId, userTurnId, 'pending', {
        sessionDoc,
        expectedTurnId,
        cancellationPolicy: 'promote',
        phase: 'settled',
        delivery: 'not_applied',
      });
      this.deps.logger.info(
        `[${sessionId}] Undelivered steer ${userTurnId} requeued as a follow-up turn`
      );
    } catch (error) {
      this.deps.logger.error(
        `[${sessionId}] Failed to requeue undelivered steer ${userTurnId}: ${formatErrorMessage(
          error
        )}`
      );
      throw error;
    }
  }

  /**
   * Flip a guide's history entry from `pending_apply` (steer intent, which
   * dispatch deliberately skips) to `pending` (dispatchable).
   *
   * Returns false when the entry has already started, finished, or been
   * canceled, so a late duplicate steer request cannot resurrect it. A missing
   * entry returns true: it has not synced here yet and the RPC offer carries the
   * payload.
   */
  private async markSteerTurnPending(
    sessionDoc: SessionDocument,
    userTurnId: string
  ): Promise<boolean> {
    const backend = await createSessionBackend(sessionDoc);
    let queueable = true;
    await backend
      .applyHistoryAction({
        kind: 'user-status',
        turnId: userTurnId,
        status: 'pending',
        requeueUndelivered: true,
      })
      .then((result) => {
        queueable = result.matched ?? false;
      });
    return queueable;
  }

  private async updateSteerTurnStatus(
    sessionId: SessionId,
    userTurnId: string,
    status: NonNullable<SessionMeta['steerTurnStatuses']>[string] | undefined,
    options: {
      sessionDoc?: SessionDocument;
      expectedTurnId?: string;
      cancellationPolicy?: SessionSteerOperationRecord['cancellationPolicy'];
      phase?: SessionSteerOperationRecord['phase'];
      delivery?: SessionSteerOperationRecord['delivery'];
      projectStatus?: boolean;
      operation?: SessionSteerOperationRecord;
    } = {}
  ): Promise<void> {
    await this.steerStatusQueue.enqueue(sessionId, async () => {
      const sessionDoc = options.sessionDoc;
      const meta = sessionDoc ? undefined : await this.getSessionMeta(sessionId);
      const backend = sessionDoc ? await createSessionBackend(sessionDoc) : undefined;
      const statuses = {
        ...(backend ? await backend.getSteerTurnStatuses() : meta?.steerTurnStatuses),
      };
      const statusChanged = statuses[userTurnId] !== status;
      if (status === undefined) delete statuses[userTurnId];
      else statuses[userTurnId] = status;

      const operationId = getSteerOperationId(userTurnId);
      const existing = backend
        ? await backend.getSteerOperationRecord(operationId)
        : meta?.steerOperationLedger?.[operationId];
      let operation = options.operation ?? existing;
      if (status !== undefined && operation) {
        operation = {
          ...operation,
          status,
          cancellationPolicy: options.cancellationPolicy ?? operation.cancellationPolicy,
          phase:
            options.operation?.phase ??
            options.phase ??
            (status === 'processing' ? 'submitted' : 'settled'),
          delivery: options.operation?.delivery ?? options.delivery ?? operation.delivery,
          updatedAt: Date.now(),
        };
      } else if (status !== undefined && options.expectedTurnId) {
        operation = {
          operationId,
          userTurnId,
          expectedTurnId: options.expectedTurnId,
          cancellationPolicy: options.cancellationPolicy ?? 'promote',
          phase: options.phase ?? 'settled',
          delivery: options.delivery ?? (status === 'pending' ? 'not_applied' : 'unknown'),
          status,
          updatedAt: Date.now(),
        };
      }

      // Delivery belongs to the adapter. A later prompt error, cleanup or
      // stale callback cannot revoke an acknowledgement.
      if (operation && existing?.delivery === 'applied') {
        if (operation.delivery === 'not_applied' || operation.delivery === 'not_submitted') return;
        operation = { ...operation, delivery: 'applied' };
      }
      if (!statusChanged && !existing && !operation) return;
      if (backend) {
        await backend.setSteerOperationRecord(operationId, operation);
        if (statusChanged && options.projectStatus !== false) {
          await backend.replaceSteerTurnStatuses(statuses);
        }
        return;
      }

      // A steer can be canceled while opening the history document is stalled.
      // Keep its control-plane recovery state durable without waiting for the
      // history backend; the next reconciliation pass will project it through
      // the bound backend once the document is available.
      const operationLedger = { ...(meta?.steerOperationLedger ?? {}) };
      if (operation) operationLedger[operationId] = operation;
      else delete operationLedger[operationId];
      await this.upsertSessionMeta(sessionId, {
        ...(statusChanged && options.projectStatus !== false
          ? { steerTurnStatuses: statuses }
          : {}),
        steerOperationLedger: operationLedger,
      });
    });
  }

  /** Acknowledges an exact recovery input, without changing a producer's activation. */
  async acknowledgeSteerTurn(sessionId: SessionId, userTurnId: string): Promise<void> {
    await this.updateSteerTurnStatus(sessionId, userTurnId, undefined);
  }

  private async setSteerHistoryStatus(
    sessionId: SessionId,
    sessionDoc: SessionDocument,
    userTurnId: string,
    status: 'processing' | 'handled' | 'failed' | 'canceled' | 'delivery_unknown',
    delivery?: SessionSteerOperationRecord['delivery']
  ): Promise<void> {
    await this.updateSteerTurnStatus(sessionId, userTurnId, status, {
      sessionDoc,
      ...(delivery ? { delivery } : {}),
    });
    await this.reconcileSteerHistory(sessionId, sessionDoc);
  }

  /** Results can arrive before the producer's history; metadata retains only their identity/state. */
  async reconcileSteerHistory(sessionId: SessionId, sessionDoc: SessionDocument): Promise<void> {
    await this.steerStatusQueue.enqueue(sessionId, async () => {
      const meta = await this.getSessionMeta(sessionId);
      const backend = await createSessionBackend(sessionDoc, meta);
      const statuses = { ...(await backend.getSteerTurnStatuses()) };
      let changed = false;
      const ledger = { ...((await backend.getSteerOperationLedger()) ?? {}) };
      if (!Object.keys(statuses).length && !Object.keys(ledger).length) return;
      const hasActiveTurn = this.getExecutionSnapshot(sessionId).hasActiveTurn;
      // Delivery proves that the provider accepted the steer, not how it ended.
      // Leave released bindings to the generation-checked pair repair, even if
      // the input arrived since the watcher's last repair attempt.
      const pending = backend.turnSettlement && this.pendingTurnInputIds(sessionId);
      for (const [operationId, existing] of Object.entries(ledger)) {
        if (hasActiveTurn || pending?.has(existing.userTurnId)) continue;
        if (existing.phase === 'prepared' && existing.delivery === 'not_submitted') {
          const operation: SessionSteerOperationRecord = {
            ...existing,
            phase: 'settled',
            delivery: 'not_applied',
            status: 'pending',
            updatedAt: Date.now(),
          };
          await backend.setSteerOperationRecord(operationId, operation);
          ledger[operationId] = operation;
          if (existing.cancellationPolicy === 'promote') {
            statuses[existing.userTurnId] = 'pending';
          } else {
            delete statuses[existing.userTurnId];
          }
          changed = true;
          continue;
        }
        if (existing.phase === 'submitted' && existing.delivery === 'applied') {
          // An interrupted or superseded execution also closes admission.
          // Retire only the transient projection. A later Stop still owns
          // the interrupted binding, and a replacement owns its own history.
          // An ACK persisted before adoption is delivery evidence only.
          // Recover "handled" solely for a positively identified legacy reply.
          const ended =
            backend.turnSettlement && this.isInboxInputEnded(sessionId, existing.userTurnId);
          const source =
            backend.turnSettlement && !ended
              ? await backend.readTurn(existing.expectedTurnId)
              : undefined;
          if (
            ended ||
            (source &&
              (source.state !== 'ready' ||
                source.turn.role !== 'assistant' ||
                source.turn.workEnd !== undefined))
          ) {
            if (statuses[existing.userTurnId] === 'processing') {
              delete statuses[existing.userTurnId];
              changed = true;
            }
            continue;
          }
          const operation: SessionSteerOperationRecord = {
            ...existing,
            phase: 'settled',
            status: 'handled',
            updatedAt: Date.now(),
          };
          await backend.setSteerOperationRecord(operationId, operation);
          ledger[operationId] = operation;
          statuses[existing.userTurnId] = 'handled';
          changed = true;
          continue;
        }
        if (existing.phase === 'submitted' && existing.delivery === 'not_applied') {
          const operation: SessionSteerOperationRecord = {
            ...existing,
            phase: 'settled',
            status: existing.cancellationPolicy === 'promote' ? 'pending' : 'canceled',
            updatedAt: Date.now(),
          };
          await backend.setSteerOperationRecord(operationId, operation);
          ledger[operationId] = operation;
          if (existing.cancellationPolicy === 'promote') {
            statuses[existing.userTurnId] = 'pending';
          } else {
            delete statuses[existing.userTurnId];
          }
          changed = true;
          continue;
        }
        if (existing.phase === 'submitted' && existing.delivery === 'unknown') {
          const operation: SessionSteerOperationRecord = {
            ...existing,
            phase: 'settled',
            delivery: 'unknown',
            status: 'delivery_unknown',
            updatedAt: Date.now(),
          };
          await backend.setSteerOperationRecord(operationId, operation);
          ledger[operationId] = operation;
          statuses[existing.userTurnId] = 'delivery_unknown';
          changed = true;
        }
      }
      for (const [turnId, status] of Object.entries(statuses)) {
        if (pending?.has(turnId) && this.getActiveUserTurnId(sessionId) !== turnId) continue;
        const turn = await backend.readTurn(turnId);
        if (turn.state !== 'ready' || turn.turn.role !== 'user') continue;
        const operationId = getSteerOperationId(turnId);
        const operation = ledger[operationId];
        const currentStatus = turn.turn.status;
        if (
          status === 'pending' &&
          currentStatus !== 'pending_apply' &&
          currentStatus !== 'pending' &&
          currentStatus !== 'seen'
        ) {
          // The exact history row already crossed the requeue fence (for
          // example, another worker started it). Do not leave a durable
          // pending mirror that can resurrect an input after that point.
          delete statuses[turnId];
          changed = true;
          continue;
        }
        const terminal =
          !!turn.turn.status &&
          !['pending_apply', 'pending', 'seen', 'processing'].includes(turn.turn.status);
        const projectedStatus =
          status === 'processing' && !hasActiveTurn
            ? operation?.phase === 'settled' && isTerminalInputStatus(operation.status)
              ? operation.status
              : operation?.phase === 'settled' &&
                  operation.delivery === 'not_applied' &&
                  operation.status === 'pending'
                ? 'pending'
                : 'delivery_unknown'
            : status;
        if (projectedStatus !== status) {
          statuses[turnId] = projectedStatus;
          changed = true;
        }
        let matched = false;
        if (!terminal) {
          const result = await backend.applyHistoryAction({
            kind: 'user-status',
            turnId,
            status: projectedStatus,
            cancellationReason:
              projectedStatus === 'canceled'
                ? this.getInboxInputCancellationReason(sessionId, turnId)
                : undefined,
            ...(status === 'pending'
              ? { requeueUndelivered: true }
              : {
                  steerProjection: true,
                  deliveredSteer: status !== 'delivery_unknown',
                }),
          });
          matched = result.matched ?? false;
        }
        if (!matched || (projectedStatus !== 'pending' && projectedStatus !== 'processing')) {
          delete statuses[turnId];
          changed = true;
        }
      }
      if (changed) await backend.replaceSteerTurnStatuses(statuses);
    });
  }

  async dispatchPreparedSessionTurn(prepared: PreparedSessionDispatchOptions): Promise<void> {
    const { sessionId, userTurnId, dispatchSource } = prepared;
    // Ordinary workspaces must stay synchronous up to the first registration below.
    const verifiedUserId = this.deps.encryptedExecution
      ? await this.verifiedRequesterUserId(sessionId, userTurnId, prepared.invocation?.inputConfig)
      : undefined;
    // Withdrawal can win while requester verification waits. No await before
    // runVisibleSessionTurn takes the shared rewrite conflict lease.
    if (prepared.isRetired?.()) return;
    const options =
      verifiedUserId && prepared.invocation
        ? {
            ...prepared,
            invocation: { ...prepared.invocation, requesterUserId: verifiedUserId },
          }
        : prepared;
    const expectedTurnId = this.getAssistantEntryIdForUserTurn(userTurnId);
    const span = startTraceSpan(this.deps.logger, 'execution.prepared_session_turn', {
      sessionId,
      userTurnId,
      turnId: expectedTurnId,
      dispatchSource,
    });
    let outcome = 'unknown';

    const self = this;
    try {
      const visibleOutcome = await this.runVisibleSessionTurn(
        {
          sessionId,
          sessionDoc: options.sessionDoc,
          userTurnId,
          invocation: options.invocation,
          dispatchSource,
          unhandledErrorCode: 'session_chat_failed',
          describeUnhandledError: (error) =>
            `[${sessionId}] Failed to process prepared session turn: ${formatErrorMessage(error)}`,
        },
        (ctx) =>
          Effect.gen(function* () {
            const access = yield* self.tryPromise(() => options.accessPromise);
            if (access.outcome === 'denied') {
              outcome = 'access-denied';
              yield* self.tryPromise(async () => await options.onAccessDenied(access));
              return undefined;
            }
            if (access.outcome === 'indeterminate') {
              outcome = 'access-indeterminate';
              // The turn stays pending for the access retry, so its Inbox input
              // must stay pending too: releasing would finish it and the retry's
              // `begin` would be rejected forever.
              ctx.runtime.withdrawInboxExecution = true;
              yield* self.tryPromise(async () => await options.onAccessIndeterminate(access));
              return undefined;
            }

            yield* self.tryPromise(async () => await options.onAccessAllowed());
            const builtRequest = yield* self.tryPromise(() => options.requestPromise);
            const plan = yield* self.tryPromise(() =>
              builtRequest.mode === 'create'
                ? self.prepareStartSessionTurn(
                    builtRequest.request,
                    { dispatchSource },
                    { sessionDoc: options.sessionDoc }
                  )
                : self.prepareContinueSessionTurn(
                    builtRequest.request,
                    { dispatchSource },
                    { sessionDoc: options.sessionDoc }
                  )
            );
            outcome = builtRequest.mode === 'create' ? 'dispatch-create' : 'dispatch-continue';
            ctx.setUnhandledErrorContext({
              code: plan.options.unhandledErrorCode,
              describe: plan.options.describeUnhandledError,
              ...(plan.options.onUnhandledError
                ? { onUnhandledError: plan.options.onUnhandledError }
                : {}),
            });
            yield* plan.body(ctx);
            return undefined;
          })
      );
      if (visibleOutcome === 'execution-deferred') await options.onExecutionDeferred?.();
      if (visibleOutcome === 'automation-admission-blocked')
        await options.onExecutionDeferred?.('automation-admission');
      if (
        outcome === 'unknown' ||
        visibleOutcome === 'duplicate' ||
        visibleOutcome === 'cancelled'
      ) {
        outcome = visibleOutcome;
      }
    } catch (error) {
      if (isSessionTurnCancelled(error)) {
        outcome = 'cancelled';
        return;
      }
      outcome = 'error';
      span.fail(error, { outcome });
      throw error;
    } finally {
      span.end({ outcome });
    }
  }

  private async readEffectiveSessionMemory(
    workspaceId: WorkspaceId,
    meta: Pick<SessionMeta, 'id' | 'bot'> | null | undefined,
    explicitMemory: MemoryBinding | undefined
  ): Promise<MemoryBinding | undefined> {
    const isBot = isBotSession(meta);
    const isCollabRequest = readSessionBotContextKind(meta) === 'collab_request';
    if (!isBot || (!isCollabRequest && explicitMemory !== undefined)) {
      return resolveEffectiveTurnMemoryBinding({
        isBot,
        isCollabRequest: false,
        explicitMemory,
        defaultMemory: undefined,
      });
    }
    const botId = readSessionBotId(meta);
    const bot = botId
      ? await readWorkspaceBotByIdFromRepo(this.deps.workspaceDocument.repo, workspaceId, botId)
      : await readWorkspaceBotForSession(this.deps.workspaceDocument.repo, workspaceId, meta);
    const defaultMemory =
      bot && verifyWorkspaceBotOwnership(bot, workspaceId) ? bot.memory : undefined;
    return resolveEffectiveTurnMemoryBinding({
      isBot: true,
      isCollabRequest,
      explicitMemory,
      defaultMemory,
    });
  }

  /**
   * MCP servers mount at ACP start, so a selected server whose catalog row or
   * local credentials changed needs the same retirement as a changed selection.
   */
  private async hasMcpConfigurationChanged(
    session: ISession,
    input: SessionTurnInputConfig,
    requesterUserId: string
  ): Promise<boolean> {
    if (mcpSelectionChanged(session, input)) return true;
    const selectedIds = input.mcpServerIds ?? [];
    if (selectedIds.length === 0) return false;
    const sessionManager = this.deps.sessionManager;
    if (
      typeof session.getMcpMount !== 'function' ||
      typeof sessionManager.readMcpConfigurationFingerprint !== 'function' ||
      typeof sessionManager.readMcpAuthRevisions !== 'function'
    )
      return false;
    if (!session.agentClient?.isCreated() || !session.acpSessionId) return false;
    const mounted = session.getMcpMount();
    if (
      mounted?.fingerprint !== undefined &&
      sessionMcpAuthRevisionsChanged(
        mounted,
        sessionManager.readMcpAuthRevisions(selectedIds, requesterUserId)
      )
    )
      return true;
    const current = await sessionManager.readMcpConfigurationFingerprint(
      selectedIds,
      requesterUserId
    );
    if (current === undefined) return false;
    return mounted?.fingerprint !== current;
  }

  private makeHandoverPreparePorts(
    sessionId: SessionId,
    sessionDoc: SessionDocument
  ): TurnHandoverPreparePorts {
    return {
      sessionId,
      machineId: this.deps.machineId,
      workspaceDocument: this.deps.workspaceDocument,
      logger: this.deps.logger,
      getSessionHistoryQuery: () => this.getSessionHistoryQuery(sessionDoc),
      readTurn: async (turnId) =>
        await (await this.getSessionBackend(sessionDoc, sessionId)).readTurn(turnId),
      waitForReplayableHistory: (excludeTurnId) =>
        this.waitForReplayableHistory({
          sessionId,
          sessionDoc,
          excludeTurnId,
          stopAtExcludeTurnId: true,
        }),
      buildAgentSwitchReplay: (excludeTurnId) =>
        this.buildHistoryReplay(sessionDoc, excludeTurnId, {
          mode: 'agent_switch',
          sessionId,
        }),
    };
  }

  private makeHandoverCommitPorts(
    sessionId: SessionId,
    sessionDoc: SessionDocument
  ): TurnHandoverCommitPorts {
    return {
      sessionId,
      now: getServerNow,
      readTurn: async (turnId, signal) => {
        if (signal?.aborted) return { state: 'missing' as const };
        const backend = await this.getSessionBackend(sessionDoc, sessionId);
        if (signal?.aborted) return { state: 'missing' as const };
        return await backend.readTurn(turnId);
      },
      upsertNoticeTurn: async (entry, beforeTurnId, signal) => {
        if (signal?.aborted) return;
        const backend = await this.getSessionBackend(sessionDoc, sessionId);
        if (signal?.aborted) return;
        await backend.applyHistoryAction({
          kind: 'upsert-turn',
          turn: entry,
          ...(beforeTurnId !== undefined ? { beforeTurnId } : {}),
        });
      },
      commitSwitchedAgentMeta: async (metaArgs, signal) => {
        if (signal?.aborted) return;
        if (typeof sessionDoc.commitAgentSwitch === 'function') {
          await sessionDoc.commitAgentSwitch(metaArgs, signal);
          return;
        }
        await this.upsertSessionMeta(sessionId, {
          ...(metaArgs.agentConfigId !== undefined
            ? { agentConfigId: metaArgs.agentConfigId }
            : {}),
          cliType: metaArgs.cliType,
          agentType: metaArgs.agentType,
          acpSessionId: metaArgs.acpSessionId,
          pendingAcpFork: undefined,
          pendingAgentSwitchHandover: metaArgs.pendingAgentSwitchHandover,
        });
      },
      updatePendingHandover: async (handover, signal) => {
        if (signal?.aborted) return;
        await this.upsertSessionMeta(sessionId, { pendingAgentSwitchHandover: handover });
      },
      clearPendingHandover: async (signal) => {
        if (signal?.aborted) return;
        await this.upsertSessionMeta(sessionId, { pendingAgentSwitchHandover: undefined });
      },
      clearRuntimeConfig: async (preserveAcpSessionId, signal) => {
        if (signal?.aborted) return;
        if (typeof sessionDoc.clearAcpRuntimeConfig === 'function') {
          await sessionDoc.clearAcpRuntimeConfig(preserveAcpSessionId, signal);
        }
      },
      persistPendingChanges: async (signal, scope = 'all') => {
        if (signal?.aborted) return;
        if (typeof sessionDoc.persistScopedWrites === 'function') {
          await sessionDoc.persistScopedWrites(scope, signal);
          return;
        }
        const repo = this.deps.workspaceDocument.repo;
        let usedScopedRepoPersist = false;
        if (
          scope !== 'meta' &&
          sessionDoc.handle?.doc &&
          typeof repo?.persistDocNow === 'function'
        ) {
          usedScopedRepoPersist = true;
          await repo.persistDocNow(
            sessionDoc.roomId || getSessionRoomId(sessionId),
            sessionDoc.handle.doc
          );
          if (signal?.aborted) return;
        }
        if (scope !== 'doc' && typeof repo?.persistMetaNow === 'function') {
          usedScopedRepoPersist = true;
          await repo.persistMetaNow();
        }
        if (usedScopedRepoPersist) return;
        await this.deps.workspaceDocument.persistPendingChanges?.('agent-switch-handover');
      },
      logWarn: (message) => {
        this.deps.logger.warn(message);
      },
    };
  }

  private runHandoverPrompt<E, R>(args: {
    sessionId: SessionId;
    sessionDoc: SessionDocument;
    plan: TurnHandoverPlan;
    acpSessionId: ACPSessionId | null | undefined;
    promptState: {
      hasPromptStarted: () => boolean;
      getSubmissionOutcome?: () => SubmissionOutcome | undefined;
      hasPriorPromptAttempt?: () => boolean;
    };
    runPrompt: Effect.Effect<void, E, R>;
  }) {
    return runPromptWithHandover({
      plan: args.plan,
      acpSessionId: args.acpSessionId,
      promptState: args.promptState,
      ports: this.makeHandoverCommitPorts(args.sessionId, args.sessionDoc),
      fence: this.handoverFence,
      runPrompt: args.runPrompt,
    });
  }

  private prepareSessionTurnHandover(args: {
    sessionId: SessionId;
    sessionDoc: SessionDocument;
    meta: SessionMeta | undefined;
    acpSessionConfig: Pick<ACPTurnConfig, 'agentConfigId' | 'cliType' | 'agentType'>;
    executionUserTurnId?: string;
    messageUserTurnId?: string;
    failureUserTurnId?: string;
  }): Effect.Effect<TurnHandoverPlan, unknown, never> {
    const self = this;
    return prepareTurnHandover({
      meta: args.meta,
      acpSessionConfig: args.acpSessionConfig,
      executionUserTurnId: args.executionUserTurnId,
      messageUserTurnId: args.messageUserTurnId,
      ports: this.makeHandoverPreparePorts(args.sessionId, args.sessionDoc),
    }).pipe(
      Effect.catchTags({
        AgentSwitchValidationError: (error) => {
          self.deps.logger.warn(`[${args.sessionId}] Agent type mismatch: ${error.message}`);
          return self.recordKnownChatFailureAndHaltEffect({
            sessionId: args.sessionId,
            sessionDoc: args.sessionDoc,
            userTurnId: args.failureUserTurnId,
            reason: 'agent_type_mismatch',
            message: error.message,
          });
        },
        AgentSwitchHistorySyncError: (error) => {
          self.deps.logger.error(`[${args.sessionId}] ${error.message}`);
          return self.recordKnownChatFailureAndHaltEffect({
            sessionId: args.sessionId,
            sessionDoc: args.sessionDoc,
            userTurnId: args.failureUserTurnId,
            reason: 'session_restore_failed',
            message: error.message,
          });
        },
        AgentSwitchPrepareIoError: (error) => Effect.fail(error.cause),
      })
    );
  }

  private async evictForTurnStart(sessionId: SessionId): Promise<MemoryPressureEvictionResult> {
    return await this.deps.evictForMemoryPressure(sessionId);
  }

  private createTurnRuntime(
    options: Pick<
      VisibleSessionTurnOptions,
      'sessionId' | 'sessionDoc' | 'session' | 'userTurnId' | 'invocation' | 'goalControl'
    > & { handle: TurnHandle<TurnRuntimeState> }
  ): TurnRuntimeState {
    const { handle } = options;
    return {
      handle,
      sessionId: options.sessionId,
      sessionDoc: options.sessionDoc,
      get turnId() {
        return handle.turnId;
      },
      userTurnId: options.userTurnId,
      invocation: options.invocation,
      goalControl: options.goalControl,
      session: options.session,
      promptStarted: false,
      get promptInFlight() {
        return handle.phase === 'prompting';
      },
      promptFailed: false,
      get finalizeStarted() {
        return handle.phase === 'finalizing';
      },
      finalizeCompleted: false,
      workspaceGitStateSynced: false,
      prePromptFailureRecorded: false,
      get cancelRequested() {
        return handle.isCancelled;
      },
      get interruptedByProcessEnd() {
        return handle.interruptedByProcessEnd;
      },
      get pendingInputOnCancel() {
        return handle.pendingInputOnCancel;
      },
      workHoldId: `turn:${options.sessionId}:${handle.turnId}`,
      workHoldActive: false,
      awaitingPermissionRequestIds: new Set<string>(),
      cancelFinalized: false,
      interruptRequested: false,
      terminateSessionOnCancel: false,
      get initializationStalled() {
        return handle.isInitStalled;
      },
      yieldedFinalization: Promise.resolve(),
      afterRelease: [],
    };
  }

  private getTurnRuntime(sessionId: SessionId, turnId: string): TurnRuntimeState | undefined {
    return this.turnControl.getExact(sessionId, turnId)?.data;
  }

  private shouldReportCancelledTurnError(runtime: TurnRuntimeState | undefined): boolean {
    if (!runtime) {
      return true;
    }
    return !runtime.finalizeCompleted;
  }

  private syncTurnWorkHold(runtime: TurnRuntimeState): void {
    const waitingCount = runtime.awaitingPermissionRequestIds?.size ?? 0;
    const shouldHold = !runtime.handle.isReleased && waitingCount === 0;
    if (shouldHold && !runtime.workHoldActive) {
      this.deps.tonboHold?.beginWork(runtime.workHoldId);
      runtime.workHoldActive = true;
    } else if (!shouldHold && runtime.workHoldActive) {
      this.deps.tonboHold?.endWork(runtime.workHoldId);
      runtime.workHoldActive = false;
    }
  }

  /** Capture a handle bound to the currently active Turn so delayed permission settles cannot affect a successor Turn. */
  capturePermissionWaitHandle(sessionId: SessionId): {
    stopSignal: AbortSignal;
    isCurrentTurn: () => boolean;
    beginPermissionWait: (requestId: string) => void;
    endPermissionWait: (requestId: string) => void;
  } | null {
    const captured = this.turnControl.get(sessionId);
    if (!captured) return null;
    const isCurrentTurn = () =>
      !captured.isReleased && this.turnControl.get(sessionId) === captured;
    return {
      stopSignal: captured.stopSignal,
      isCurrentTurn,
      beginPermissionWait: (requestId: string) => {
        if (!isCurrentTurn()) return;
        const waiting = captured.data.awaitingPermissionRequestIds;
        if (waiting.has(requestId)) return;
        waiting.add(requestId);
        this.syncTurnWorkHold(captured.data);
      },
      endPermissionWait: (requestId: string) => {
        if (!captured.data.awaitingPermissionRequestIds.delete(requestId)) return;
        this.syncTurnWorkHold(captured.data);
      },
    };
  }

  private registerTurnRuntime(
    options: Pick<
      VisibleSessionTurnOptions,
      'sessionId' | 'sessionDoc' | 'session' | 'userTurnId' | 'invocation' | 'goalControl'
    > & { turnId: string }
  ): TurnRuntimeState | undefined {
    const handle = Effect.runSync(
      this.turnControl.tryRegister(options.sessionId, options.turnId, (createdHandle) =>
        this.createTurnRuntime({ ...options, handle: createdHandle })
      )
    );
    if (!handle) return undefined;
    this.syncTurnWorkHold(handle.data);
    this.releasedTurnBySession.delete(options.sessionId);
    this.interruptOutOfTurnStop(options.sessionId);
    // A newer Turn owns the Session's completion signals from here on.
    this.withdrawNativeWorkCompletion(options.sessionId);
    return handle.data;
  }

  private readonly outOfTurnStopScope = Effect.runSync(Scope.make());
  private readonly outOfTurnStops = Effect.runSync(
    Scope.provide(FiberMap.make<SessionId, 'settled' | 'retired', never>(), this.outOfTurnStopScope)
  );

  private interruptOutOfTurnStop(sessionId: SessionId): void {
    if (!FiberMap.hasUnsafe(this.outOfTurnStops, sessionId)) return;
    void this.ownBookkeeping(
      sessionId,
      Effect.runPromise(FiberMap.remove(this.outOfTurnStops, sessionId))
    );
  }

  private readNativeWorkRunning(session: ISession | undefined | null): boolean {
    if (!session || session.hasLiveAgentProcess?.() === false) return false;
    try {
      const work = session.agentClient?.getNativeWork?.();
      return work === 'running' || work === 'requires_action';
    } catch (cause) {
      this.deps.logger.debug(
        `[${session.sessionId}] Native agent work unreadable: ${formatErrorMessage(cause)}`
      );
      return false;
    }
  }

  private stopOutOfTurnActivity(
    sessionId: SessionId,
    liveSession: ISession | undefined | null
  ): Effect.Effect<void> {
    const self = this;
    return Effect.gen(function* () {
      if (
        !liveSession?.agentClient?.isCreated() ||
        !liveSession.acpSessionId ||
        liveSession.hasLiveAgentProcess?.() === false
      ) {
        self.deps.outOfTurnPresence?.clearOutOfTurnActivity(sessionId, 'all');
        self.deps.clearSessionActivePresence(sessionId);
        return;
      }
      if (self.shutdownAbort.signal.aborted) return;
      const { acpSessionId, agentClient } = liveSession;
      const clearOutOfTurn = (scope: 'late-stream' | 'all') => {
        if (!self.shutdownAbort.signal.aborted && !self.turnControl.get(sessionId)) {
          self.deps.outOfTurnPresence?.clearOutOfTurnActivity(sessionId, scope);
        }
      };

      yield* FiberMap.remove(self.outOfTurnStops, sessionId);
      yield* FiberMap.run(
        self.outOfTurnStops,
        sessionId,
        stopOutOfTurnActivityEffect({
          cancelDrainMs: TURN_BUDGETS.cancelDrainMs,
          agentCleanupMs: TURN_BUDGETS.agentCleanupMs,
          isStillActive: () =>
            self.deps.sessionManager.getSession(sessionId) === liveSession &&
            liveSession.hasLiveAgentProcess?.() !== false &&
            (self.readNativeWorkRunning(liveSession) ||
              self.deps.outOfTurnPresence?.getOutOfTurnActivity(sessionId) !== null),
          clearOutOfTurn,
          sendCancel: () =>
            Effect.tryPromise({
              try: () => agentClient.cancel(acpSessionId),
              catch: (cause) => cause,
            }),
          retire: () =>
            Effect.tryPromise({
              try: () => {
                if (
                  self.shutdownAbort.signal.aborted ||
                  self.turnControl.get(sessionId) ||
                  self.deps.sessionManager.getSession(sessionId) !== liveSession ||
                  liveSession.hasLiveAgentProcess?.() === false
                ) {
                  return Promise.resolve();
                }
                self.deps.logger.warn(
                  `[${sessionId}] Out-of-turn agent did not stop after cancel; retiring agent process`
                );
                const pending =
                  self.deps.sessionManager.retireSessionForReconfiguration(liveSession);
                void self.ownBookkeeping(sessionId, pending);
                return pending;
              },
              catch: (cause) => cause,
            }),
        })
      );
    });
  }

  /** Completion publications still waiting for agent work that outlived their Turn. */
  private readonly nativeWorkSupersede = new Map<SessionId, Map<() => void, string>>();

  /**
   * Withdraws any pending post-turn background completion wait so Stop, archive, delete,
   * or a newer Turn will not emit stale `nativeWorkInterrupted` notices or outcomes.
   */
  withdrawNativeWorkCompletion(sessionId: SessionId, turnId?: string): void {
    const pending = this.nativeWorkSupersede.get(sessionId);
    if (!pending) return;
    for (const [withdraw, owner] of [...pending]) {
      if (turnId === undefined || owner === turnId) withdraw();
    }
  }

  private registerNativeWorkWithdraw(
    sessionId: SessionId,
    turnId: string,
    withdraw: () => void
  ): () => void {
    const pending = this.nativeWorkSupersede.get(sessionId) ?? new Map<() => void, string>();
    pending.set(withdraw, turnId);
    this.nativeWorkSupersede.set(sessionId, pending);
    return () => {
      pending.delete(withdraw);
      if (!pending.size && this.nativeWorkSupersede.get(sessionId) === pending)
        this.nativeWorkSupersede.delete(sessionId);
    };
  }

  /**
   * Watches the released Turn's own agent instance while it still reports active
   * `running` work (its own model turn or a detached subagent). Auxiliary
   * `background` work (such as a dev server terminal) does not withhold turn
   * completion, and agents that report no `sessionActivity` keep immediate completion.
   */
  private watchNativeWork(sessionId: SessionId, turnId: string): NativeWorkWatch | undefined {
    const sessionManager = this.deps.sessionManager;
    const session = sessionManager.getSession(sessionId);
    const client = session?.agentClient;
    if (!session || !client || session.hasLiveAgentProcess?.() === false) return undefined;
    const readPending = (): 'running' | null =>
      this.readNativeWorkRunning(session) ? 'running' : null;
    // An unreadable observation must not hold back completion; publish it as before.
    if (readPending() === null) return undefined;
    const isInstanceLive = () =>
      sessionManager.getSession(sessionId) === session && session.hasLiveAgentProcess?.() !== false;
    return {
      current: readPending,
      subscribe: (onEvent) => {
        const unregister = this.registerNativeWorkWithdraw(sessionId, turnId, () =>
          onEvent('superseded')
        );
        // Detach publishes null before removing the instance; read it after that.
        const onChanged = (changed: SessionId) => {
          if (changed !== sessionId) return;
          queueMicrotask(() => onEvent(isInstanceLive() ? 'changed' : 'ended'));
        };
        const onEnded = (event: { sessionId: SessionId }) => {
          if (event.sessionId === sessionId) onEvent('ended');
        };
        sessionManager.on('onNativeWorkChanged', onChanged);
        sessionManager.on('exit', onEnded);
        sessionManager.on('terminated', onEnded);
        if (!isInstanceLive()) queueMicrotask(() => onEvent('ended'));
        return () => {
          unregister();
          sessionManager.off('onNativeWorkChanged', onChanged);
          sessionManager.off('exit', onEnded);
          sessionManager.off('terminated', onEnded);
        };
      },
    };
  }

  /**
   * The runtime whose invocation the Session's Agent currently acts for: the
   * registered turn, else the last cleanly released turn while that same Agent
   * process is still live. Only that Agent holds the Session's tool binding, so a
   * call proves it is working; whether it reports its own activity does not
   * matter (Codex reports none to Lody). A replaced or exited Agent acts for nobody.
   */
  private readInvokingRuntime(sessionId: SessionId): TurnRuntimeState | undefined {
    const live = this.turnControl.get(sessionId)?.data;
    if (live) return live;
    const released = this.releasedTurnBySession.get(sessionId);
    if (!released) return undefined;
    const session = released.session;
    if (
      !session ||
      this.deps.sessionManager.getSession(sessionId) !== session ||
      session.hasLiveAgentProcess?.() === false
    ) {
      this.releasedTurnBySession.delete(sessionId);
      return undefined;
    }
    return released;
  }

  /** The Agent process ended or was replaced; its self-started work ends with it. */
  forgetReleasedTurn(sessionId: SessionId): void {
    this.releasedTurnBySession.delete(sessionId);
    this.interruptOutOfTurnStop(sessionId);
  }

  private canContinueAfterRelease(runtime: TurnRuntimeState): boolean {
    return (
      runtime.promptStarted &&
      Boolean(runtime.session) &&
      !runtime.cancelRequested &&
      !runtime.releaseFailure &&
      !runtime.disconnectedTransport &&
      !runtime.initializationStalled &&
      !(
        runtime.inboxOwner?.input &&
        this.isInboxInputCanceled(runtime.sessionId, runtime.inboxOwner.input.inputId)
      )
    );
  }

  /**
   * The only way a turn gives up its in-process slot: drop its live Inbox execution id
   * and its runtime registration. Idempotent and keyed by handle identity, so it never
   * frees a successor. Writing the durable release receipt is the caller's separate step.
   */
  private freeTurnSlot(runtime: TurnRuntimeState): void {
    if (runtime.inboxOwner) this.liveInboxExecutionIds.delete(runtime.inboxOwner.id);
    this.releaseTurnRuntime(runtime);
  }

  /** A retired or force-released execution ends as `failed`; a repeated write is a no-op. */
  private async writeFailedRelease(owner: InboxExecutionHandle): Promise<void> {
    await this.operationInbox?.release({
      ...owner.input,
      executionId: owner.id,
      outcome: 'failed',
    });
  }

  private releaseTurnRuntime(runtime: TurnRuntimeState): void {
    const { sessionId, turnId } = runtime;
    const releasedOwner = Effect.runSync(runtime.handle.release());
    if (releasedOwner) {
      runtime.awaitingPermissionRequestIds?.clear();
      this.syncTurnWorkHold(runtime);
      const rawPrompt =
        runtime.session?.agentClient?.pendingPromptCompletion ?? runtime.rawPromptCompletion;
      if (runtime.releaseFailure && rawPrompt) {
        void rawPrompt.then(
          () => {
            if (!runtime.disconnectedTransport) this.releaseParentAdmission(runtime);
          },
          () => {
            /* Recovery owns an unconfirmed release. */
          }
        );
      } else {
        this.releaseParentAdmission(runtime);
      }
      if (this.canContinueAfterRelease(runtime)) this.releasedTurnBySession.set(sessionId, runtime);
      else this.releasedTurnBySession.delete(sessionId);
      // A queue signal may already have been observed while this turn owned
      // the session. Re-check after releasing this exact handle, even on
      // legacy hosts without an Inbox wake or another document event.
      if (runtime.resumeQueueAfterInterrupt) {
        void this.ownBookkeeping(sessionId, this.deps.processMessageQueue(sessionId));
      }
      daemonLossObserver.changed();
    }
    // Safety net: drop per-turn analytics state if the turn ended without a
    // completed/failed capture (e.g. cancellation), so the map cannot leak.
    if (releasedOwner || this.turnAnalyticsBySession.get(sessionId)?.turnId === turnId) {
      this.turnAnalyticsBySession.delete(sessionId);
    }
  }

  private releaseParentAdmission(runtime: TurnRuntimeState): void {
    const release = runtime.releaseParentAdmission;
    runtime.releaseParentAdmission = undefined;
    release?.();
  }

  private tryPromise<T>(
    try_: (signal: AbortSignal) => Promise<T>
  ): Effect.Effect<T, unknown, never> {
    return Effect.tryPromise({
      try: try_,
      catch: (error) => error,
    });
  }

  private ignoreWithWarning(
    sessionId: SessionId,
    description: string,
    effect: Effect.Effect<unknown, unknown, never>
  ): Effect.Effect<void, never, never> {
    return effect.pipe(
      Effect.asVoid,
      Effect.catch((error) =>
        Effect.sync(() => {
          this.deps.logger.warn(`[${sessionId}] ${description}: ${formatErrorMessage(error)}`);
        })
      )
    );
  }

  private async awaitTurnFiber<T>(
    fiber: Fiber.Fiber<T, unknown>,
    sessionId: SessionId,
    turnId: string
  ): Promise<T> {
    const exit = await Effect.runPromise(Fiber.await(fiber));
    if (Exit.isSuccess(exit)) {
      return exit.value;
    }
    const failure = Cause.findErrorOption(exit.cause);
    if (failure._tag === 'Some') {
      throw failure.value;
    }
    if (Cause.hasInterrupts(exit.cause)) {
      throw new SessionTurnCancelled({ sessionId, turnId });
    }
    throw new Error(Cause.pretty(exit.cause));
  }

  private requestTurnInterrupt(runtime: TurnRuntimeState): void {
    if (runtime.interruptRequested) {
      return;
    }
    const fiber = runtime.fiber;
    if (!fiber) {
      return;
    }
    runtime.interruptRequested = true;
    void Effect.runPromise(Fiber.interrupt(fiber)).catch((error: unknown) => {
      this.deps.logger.warn(
        `[${runtime.sessionId}] Failed to interrupt turn ${runtime.turnId}: ${formatErrorMessage(error)}`
      );
    });
  }

  private requestAgentCancelInBackground(runtime: TurnRuntimeState, stage: string): void {
    const runtimeSession =
      runtime.session ?? this.deps.sessionManager.getSession(runtime.sessionId);
    if (!runtimeSession?.agentClient?.isCreated() || !runtimeSession.acpSessionId) {
      return;
    }

    void runtimeSession.agentClient
      .cancel(runtimeSession.acpSessionId)
      .then(() => {
        this.deps.logger.debug(
          `[${runtime.sessionId}] Cancel signal sent to agent for ${stage} turn ${runtime.turnId}`
        );
      })
      .catch((error: unknown) => {
        this.deps.logger.debug(
          `[${runtime.sessionId}] Failed to cancel ${stage} turn ${runtime.turnId}: ${formatErrorMessage(error)}`
        );
        this.reportSessionStopFailure(runtime.sessionId, runtime.turnId, 'cancel', error, runtime);
      });
  }

  private reportSessionStopFailure(
    sessionId: SessionId,
    turnId: string,
    phase: SessionStopFailurePhase,
    error: unknown,
    runtime?: TurnRuntimeState
  ): void {
    if (runtime) {
      if (this.getTurnRuntime(sessionId, turnId) !== runtime) return;
      runtime.reportedStopFailures ??= new Set();
      if (runtime.reportedStopFailures.has(phase)) return;
      runtime.reportedStopFailures.add(phase);
    }
    // Reporting must not delay termination or keep a completed raw request owned.
    // The MessageHandler history writer owns persistence of this system notice.
    void this.deps
      .recordSessionStopFailure(sessionId, turnId, {
        phase,
        message: formatErrorMessage(error, { includeStack: true }),
      })
      .catch((noticeError: unknown) => {
        this.deps.logger.warn(
          `[${sessionId}] Failed to report Stop ${phase} failure: ${formatErrorMessage(noticeError)}`
        );
      });
  }

  private terminatePendingSessionWhenReady(options: {
    sessionId: SessionId;
    turnId: string;
    pendingSession: Promise<ISession>;
  }): void {
    void options.pendingSession
      .then(async (session) => {
        try {
          await session.terminate(true);
        } catch (error) {
          this.deps.logger.debug(
            `[${options.sessionId}] Failed to terminate pending session after stop request for turn ${options.turnId}: ${formatErrorMessage(error)}`
          );
        }
      })
      .catch((error: unknown) => {
        this.deps.logger.debug(
          `[${options.sessionId}] Pending session did not finish after stop request for turn ${options.turnId}: ${formatErrorMessage(error)}`
        );
      });
  }

  /**
   * Release what a stalled initialization was holding.
   *
   * The stall is a failure, not a cancellation, so it must not go through
   * `finalizeCancelledTurnEffect` — that would mark the user's turn cancelled.
   * But that finalizer also owned the pending-create cleanup, and the stall is
   * the first halt that can land WHILE `SessionManager.createSession` is still
   * in flight, so the release has to happen here instead.
   *
   * Detaching matters more than terminating: the create is cached in
   * `pendingSessionCreates` keyed by session id, so leaving it there hands the
   * user's retry the very same wedged promise and stalls it again — the
   * documented retry path would not actually recover. Nothing here awaits the
   * wedged promise; if it ever settles, the manager's reaper terminates the
   * Session it produced.
   */
  private finalizeStalledInitializationEffect(
    runtime: TurnRuntimeState
  ): Effect.Effect<void, never, never> {
    const self = this;
    return Effect.gen(function* () {
      self.deps.clearActiveTurnId(runtime.sessionId, runtime.turnId);

      // A Session that already materialized is owned by this turn and nobody
      // else will stop it.
      const session = runtime.session;
      if (session) {
        yield* self.ignoreWithWarning(
          runtime.sessionId,
          'Failed to terminate session after initialization stalled',
          self.tryPromise(() => session.terminate(true))
        );
        return;
      }

      const detached = self.deps.sessionManager.abandonPendingSessionCreate(
        runtime.sessionId,
        'initialization-stalled'
      );
      if (detached || !runtime.pendingSession) {
        return;
      }
      // The pending promise did not come from the dedupe map (nothing to
      // detach), so reap it directly rather than leaving a possible orphan.
      self.terminatePendingSessionWhenReady({
        sessionId: runtime.sessionId,
        turnId: runtime.turnId,
        pendingSession: runtime.pendingSession,
      });
    });
  }

  private drainCancelledPrompt(
    session: ISession,
    runtime?: TurnRuntimeState,
    turnId = runtime?.turnId
  ): Promise<void> {
    if (runtime?.cancellationDrain) return runtime.cancellationDrain;
    const getPendingWork = () =>
      [
        runtime?.rawPromptCompletion,
        session.agentClient?.pendingPromptCompletion,
        ...(runtime?.pendingSteerConfig ?? []),
      ].filter((work): work is Promise<void> => !!work);
    if (getPendingWork().length === 0) return Promise.resolve();

    const drain = Effect.runPromise(
      drainCancelledPromptEffect({
        cancelDrainMs: TURN_BUDGETS.cancelDrainMs,
        getPendingWork,
        isStillCurrentOwner: () =>
          !runtime || this.getTurnRuntime(runtime.sessionId, runtime.turnId) === runtime,
        onDrainTimeout: (timeoutError) =>
          Effect.sync(() => {
            this.deps.logger.warn(
              `[${session.sessionId}] ACP prompt did not finish after cancellation; terminating session before reuse`
            );
            if (turnId) {
              this.reportSessionStopFailure(
                session.sessionId,
                turnId,
                'timeout',
                timeoutError,
                runtime
              );
            }
          }),
        terminateSessionForce: () =>
          Effect.tryPromise({
            try: () =>
              withTimeout(
                session.terminate(true),
                TURN_BUDGETS.agentCleanupMs,
                'Cancelled Agent termination timed out'
              ),
            catch: (cause) => cause,
          }).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                // Normal native handoffs also drain older requests here.
                // Only a cancelled owner may unwind without its prompt callback.
                if (
                  runtime?.cancelRequested &&
                  this.getTurnRuntime(runtime.sessionId, runtime.turnId) === runtime
                ) {
                  this.deps.sessionManager.detachSession(session);
                  this.requestTurnInterrupt(runtime);
                }
              })
            )
          ),
        onTerminateFailed: (error) =>
          Effect.sync(() => {
            this.deps.logger.warn(
              `[${session.sessionId}] Failed to terminate cancelled session; retiring Agent: ${formatErrorMessage(error)}`
            );
            if (turnId) {
              this.reportSessionStopFailure(
                session.sessionId,
                turnId,
                'terminate',
                new Error(`${formatErrorMessage(error)}; continuing with a new Agent`),
                runtime
              );
            }
            // Failed termination is not permission to reuse a busy agent.
            if (runtime) {
              runtime.releaseFailure = error;
              this.requestTurnInterrupt(runtime);
            }
          }),
      })
    );
    if (runtime) runtime.cancellationDrain = drain;
    return drain;
  }

  private createAcpReplaySuppressionResource(sessionId: SessionId): {
    acquire: Effect.Effect<void, never, Scope.Scope>;
    release: Effect.Effect<void, never, never>;
  } {
    let active = false;
    const release = Effect.sync(() => {
      if (!active) {
        return;
      }
      active = false;
      try {
        this.deps.endACPReplaySuppression(sessionId);
      } catch (error) {
        this.deps.logger.warn(
          `[${sessionId}] Failed to release ACP replay suppression: ${formatErrorMessage(error)}`
        );
      }
    });

    return {
      acquire: Effect.acquireRelease(
        Effect.sync(() => {
          if (active) {
            return;
          }
          this.deps.beginACPReplaySuppression(sessionId);
          active = true;
        }),
        () => release
      ).pipe(Effect.asVoid),
      release,
    };
  }

  /** The lease latches its native stall signal before observers can subscribe. */
  private awaitInitializationStall(
    sessionId: SessionId,
    sessionDoc: SessionDocument,
    runtime: TurnRuntimeState,
    lease: SessionActivePresenceLease
  ): Effect.Effect<never, unknown, never> {
    return lease.awaitInitializationStall.pipe(
      Effect.tap(() => runtime.handle.recordInitStall()),
      Effect.flatMap((stall) =>
        this.recordKnownChatFailureAndHaltEffect({
          sessionId,
          sessionDoc,
          userTurnId: runtime.userTurnId,
          reason: 'session_init_failed',
          message: formatInitializationStallMessage(stall),
        })
      )
    );
  }

  private acquireSessionActivePresence(
    sessionId: SessionId,
    phase: SessionActivePresencePhase | null
  ): Effect.Effect<SessionActivePresenceLease, unknown, Scope.Scope> {
    return this.deps.holdSessionActivePresence(sessionId, phase);
  }

  private finalizeCancelledTurnEffect(
    options: TurnCancellationFinalizerOptions
  ): Effect.Effect<void, never, never> {
    const runtime = this.getTurnRuntime(options.sessionId, options.turnId);
    if (runtime?.cancelFinalized) {
      return Effect.void;
    }

    const self = this;
    return Effect.gen(function* () {
      if (runtime) {
        runtime.cancelFinalized = true;
        if (!runtime.interruptedByProcessEnd) self.decideTurnHistory(runtime, 'canceled');
        yield* runtime.handle.stopAnyTurn({ _tag: 'InternalAbort', pendingInput: 'preserve' });
        runtime.steerWaitController?.abort();
      }
      self.deps.clearActiveTurnId(options.sessionId, options.turnId);

      const sessionToTerminate = options.session ?? null;
      if (options.terminateSession && !sessionToTerminate && options.pendingSession) {
        const abandoned =
          self.deps.sessionManager.abandonPendingSessionCreate?.(
            options.sessionId,
            'turn-cancelled'
          ) ?? false;
        if (!abandoned) {
          self.terminatePendingSessionWhenReady({
            sessionId: options.sessionId,
            turnId: options.turnId,
            pendingSession: options.pendingSession,
          });
        }
      }

      if (options.terminateSession && sessionToTerminate) {
        yield* self.ignoreWithWarning(
          options.sessionId,
          'Failed to terminate session after stop request',
          self
            .tryPromise(() =>
              withTimeout(
                sessionToTerminate.terminate(true),
                TURN_BUDGETS.agentCleanupMs,
                'Cancelled Agent termination timed out'
              )
            )
            .pipe(
              Effect.tapError((error) =>
                Effect.sync(() => {
                  if (runtime) runtime.releaseFailure = error;
                  self.reportSessionStopFailure(
                    options.sessionId,
                    options.turnId,
                    'terminate',
                    error,
                    runtime
                  );
                })
              )
            )
        );
      }

      // Persist the cancellation outcome before ACP finalization can expose a
      // terminal assistant entry. Operation reconciliation treats a terminal
      // assistant as success unless the user turn already carries a stronger
      // failed/cancelled outcome, so reversing these writes creates a window
      // where a cancelled turn can be durably folded as succeeded.
      // A shutdown interruption leaves the same trace as a crash: the input stays
      // `processing` and claimed in metadata until the next start continues it.
      if (!runtime?.interruptedByProcessEnd && (!runtime || options.userTurnId))
        yield* self.ignoreWithWarning(
          options.sessionId,
          'Failed to mark dispatch cancelled',
          self.tryPromise(() =>
            self.markDispatchCancelled(options.sessionId, options.sessionDoc, options.userTurnId)
          )
        );

      if (options.reportTurnError) {
        yield* self.ignoreWithWarning(
          options.sessionId,
          'Failed to finalize ACP state for cancelled turn',
          self.tryPromise(() =>
            self.handleTurnError(options.sessionId, options.sessionDoc, new Error('cancelled'), {
              promptStarted: false,
            })
          )
        );
      }

      if (options.session) {
        const session = options.session;
        yield* self.tryPromise(() =>
          self.runWorkspaceFinalization(options.sessionId, options.turnId, (signal) =>
            self.syncWorkspaceGitStateOnce(options.sessionId, options.turnId, session, signal)
          )
        );
      }

      yield* self.ignoreWithWarning(
        options.sessionId,
        'Failed to set cancelled turn status to idle',
        self.tryPromise(() => setTurnIdle(options.sessionDoc, options.userTurnId))
      );

      const sessionToDrain = options.session;
      if (sessionToDrain && !options.terminateSession) {
        // Keep the execution owner until ACP has actually finished. Otherwise
        // the next queued turn can reach the still-busy adapter after local abort.
        yield* self.tryPromise(() =>
          self.drainCancelledPrompt(sessionToDrain, runtime, options.turnId)
        );
      }

      if (runtime?.promptStarted) {
        yield* self.ignoreWithWarning(
          options.sessionId,
          'Failed to settle context compaction after cancelled ACP prompt stopped',
          self.tryPromise(async () => {
            await self.deps.turnFinalization.finalizeACPState(
              options.sessionId,
              options.turnId,
              'cancelled'
            );
            await self.runWorkspaceFinalization(
              options.sessionId,
              options.turnId,
              async (signal) => {
                await self.persistTurnDiffsAndFlushUsage(options.sessionId, options.turnId, signal);
                signal.throwIfAborted();
                await self.deps.turnFinalization.refreshCodeCollabSharedState?.(
                  options.sessionId,
                  signal
                );
              }
            );
          })
        );
      }
    }).pipe(
      Effect.uninterruptible,
      Effect.catch((error) =>
        Effect.sync(() => {
          self.deps.logger.warn(
            `[${options.sessionId}] Failed to finalize cancelled turn ${options.turnId}: ${formatErrorMessage(error)}`
          );
        })
      )
    );
  }

  private async recordPrePromptFailure(
    sessionId: SessionId,
    sessionDoc: SessionDocument,
    runtime: TurnRuntimeState | undefined,
    error: unknown
  ): Promise<void> {
    if (
      !runtime ||
      runtime.promptStarted ||
      runtime.cancelRequested ||
      runtime.prePromptFailureRecorded
    ) {
      return;
    }
    // `handleTurnError` always runs next in this flow and owns the classified
    // notice for ACP-shaped errors (including auth-required) and agent
    // disconnects. Recording a generic pre-prompt notice here as well would
    // show the user two `chat_failed` entries for one failed turn.
    if (parseACPError(error) || isAgentDisconnectedError(error)) {
      return;
    }
    runtime.prePromptFailureRecorded = true;
    const message = describeSessionStartFailure(runtime.startStage, formatReportedError(error));
    if (isGitExecutableNotFoundError(error)) {
      await this.recordTurnFailure(
        sessionDoc,
        'turn_pre_prompt_failed',
        message,
        GIT_EXECUTABLE_NOT_FOUND_CODE
      );
    } else {
      await this.recordTurnFailure(sessionDoc, 'turn_pre_prompt_failed', message);
    }
    this.deps.logger.debug(
      `[${sessionId}] Recorded pre-prompt failure notice for turn ${runtime.turnId}`
    );
  }

  /** Called only by the serialized dispatch watcher with no live turn owner. */
  async recoverUncertainEncryptedTurn(
    sessionId: SessionId,
    sessionDoc: SessionDocument,
    userTurnId: string
  ): Promise<boolean> {
    const gate = this.deps.encryptedExecution;
    if (!gate || this.getExecutionSnapshot(sessionId).hasActiveTurn) return false;
    const release = this.tryAcquireSessionRewriteConflictLease(sessionId);
    if (!release) return false;
    try {
      const meta = await this.getSessionMeta(sessionId);
      const backend = await createSessionBackend(sessionDoc, meta);
      const read = await backend.readTurn(userTurnId);
      if (
        read.state === 'ready' &&
        isTerminalInputStatus(read.turn.status) &&
        meta?.processingUserMsgId !== userTurnId
      )
        return false;
      const state = await Effect.runPromise(gate.readState({ sessionId, userTurnId }));
      if (state !== 'uncertain') return false;
      return await this.settleUncertainEncryptedTurn(sessionId, sessionDoc, userTurnId);
    } finally {
      release();
    }
  }

  private async settleUncertainEncryptedTurn(
    sessionId: SessionId,
    sessionDoc: SessionDocument,
    userTurnId: string
  ): Promise<boolean> {
    await this.deps.awaitTurnHistoryGate?.(sessionId);
    const backend = await this.getSessionBackend(sessionDoc, sessionId);
    const user = await backend.readTurn(userTurnId);
    if (user.state === 'ready' && isTerminalInputStatus(user.turn.status)) {
      const meta = await this.getSessionMeta(sessionId);
      if (meta?.processingUserMsgId !== userTurnId) return false;
      // A stale running pointer does not undo a user's terminal decision.
      await this.upsertSessionMeta(sessionId, { processingUserMsgId: undefined });
      await setTurnIdle(sessionDoc, userTurnId);
      await backend.flushLocalWrites();
      return true;
    }
    const noticeId = `e2ee-interrupted:${userTurnId}`;
    // Recovery owns the rewrite lease. Fold primary pages without waiting for
    // an inspection index, retaining only the reply IDs that still need closing.
    const { hasNotice, completed, unfinished } = await backend.foldHistory(
      () => ({ inTurn: false, hasNotice: false, completed: false, unfinished: [] as string[] }),
      (state, entry) => {
        if (entry.role === 'user') state.inTurn = entry.id === userTurnId;
        const reply = entry.role === 'assistant' && entry.userTurnId === userTurnId;
        if (
          entry.id === noticeId ||
          ((reply || (state.inTurn && entry.role === 'system')) &&
            entry.items?.some(
              (item) => item.type === 'system_notice' && item.name === 'chat_failed'
            ))
        )
          state.hasNotice = true;
        if (!reply) return;
        if (typeof entry.endedAt === 'number') state.completed = true;
        else state.unfinished.push(entry.id);
      }
    );
    // Recovery itself closes replies only after durably writing the notice.
    if (!hasNotice && completed) return false;
    if (!hasNotice) {
      await backend.applyHistoryAction({
        kind: 'upsert-turn',
        turn: {
          id: noticeId,
          role: 'system',
          userTurnId,
          timestamp: new Date().toISOString(),
          fileDiff: [],
          items: [
            {
              type: 'system_notice',
              name: 'chat_failed',
              meta: {
                reason: 'turn_pre_prompt_failed',
                message:
                  'The previous run was interrupted by a device shutdown or crash. Its outcome is unknown, so it was not retried automatically to avoid duplicate execution. Check its effects before sending a new message.',
              },
            },
          ],
        },
      });
      await backend.flushLocalWrites();
    }
    for (const turnId of unfinished) {
      const endedAt = Date.now();
      const persisted = await backend.applyHistoryAction({
        kind: 'finish-assistant',
        turnId,
        endedAt,
      });
      if (persisted.matched)
        this.deps.turnFinalization.onRecoveredTurnFinished?.(
          sessionId,
          sessionDoc,
          backend,
          turnId,
          endedAt,
          'error'
        );
    }
    const outcome = await this.setTerminalUserTurnStatus(
      sessionId,
      sessionDoc,
      userTurnId,
      'failed'
    );
    if (!outcome) return false;
    const meta = await this.getSessionMeta(sessionId);
    // An interrupted encrypted claim can predate the last handled input.
    const patch = terminalDispatchPatch(meta, userTurnId, outcome.status, outcome.authority);
    if (patch && (!meta?.lastHandledUserMsgId || meta.lastHandledUserMsgId === userTurnId))
      await this.upsertSessionMeta(sessionId, patch);
    else if (meta?.processingUserMsgId === userTurnId)
      await this.upsertSessionMeta(sessionId, { processingUserMsgId: undefined });
    await setTurnIdle(sessionDoc, userTurnId);
    await backend.flushLocalWrites();
    return true;
  }

  private async recordKnownChatFailure(options: {
    sessionId: SessionId;
    sessionDoc: SessionDocument;
    userTurnId?: string;
    reason: ChatFailedReason;
    code?: string;
    message: string;
  }): Promise<void> {
    const notificationRuntime = this.turnControl.get(options.sessionId)?.data;
    if (notificationRuntime)
      notificationRuntime.notificationOutcome = {
        kind: 'failed',
        code: options.code ?? options.reason,
      };
    // turn_failed (spec §5b, P0). These are known, pre-prompt halts — not ACP
    // protocol errors — so is_acp_error=false.
    this.captureTurnFailed(options.sessionId, notificationRuntime?.turnId, options.reason, false);
    // session/restore_failed & session/init_failed (spec §5b, P0): the two known
    // halts that map to dedicated lifecycle events.
    if (options.reason === 'session_restore_failed') {
      captureCli(
        'session/restore_failed',
        {
          ...this.baseSessionAnalyticsProps(options.sessionId),
          reason: options.reason,
        },
        { tier: 'A' }
      );
    } else if (options.reason === 'session_init_failed') {
      captureCli(
        'session/init_failed',
        {
          ...this.baseSessionAnalyticsProps(options.sessionId),
          failure_stage: 'session_init',
          chat_failed_reason: options.reason,
        },
        { tier: 'A' }
      );
    }
    await this.deps.recordChatFailure(options.sessionDoc, options.reason, options.message);
    if (options.userTurnId) {
      await this.settleDispatch(
        options.sessionId,
        options.sessionDoc,
        options.userTurnId,
        'failed'
      );
    }
    await setTurnIdle(options.sessionDoc, options.userTurnId);
  }

  /**
   * Rust publishes its normal assistant release only after visible output and
   * both history writes succeeded. The shared input fence alone proves no such
   * thing. The local history replica may still be several turns behind.
   */
  private hasRustCompletion(sessionId: SessionId, inputId: string, userId: string): boolean {
    const inbox = this.operationInbox;
    const scope = { workspaceId: this.deps.workspaceId, sessionId, userId };
    return (
      !!inbox &&
      !this.deps.encryptedExecution &&
      inbox.executionRelease(scope, `assistant-${inputId}`) === 'normal' &&
      inbox.inputKind(scope, inputId) === 'human' &&
      inbox.inputEnded(scope.workspaceId, sessionId, inputId)
    );
  }

  async repairCompletedRustInput(
    sessionId: SessionId,
    sessionDoc: SessionDocument,
    userTurnId: string,
    requester?: string
  ): Promise<boolean> {
    if (!this.operationInbox || this.deps.encryptedExecution) return false;
    const meta = await this.getSessionMeta(sessionId);
    const backend = await createSessionBackend(sessionDoc, meta);
    const read = await backend.readTurn(userTurnId);
    const turn = read.state === 'ready' ? read.turn : undefined;
    const userId = turn?.userId ?? requester ?? meta?.userId;
    if (!userId || (requester && userId !== requester)) return false;
    if (!this.hasRustCompletion(sessionId, userTurnId, userId)) return false;

    if (!turn) {
      this.recordTerminalUserTurnStatusWithoutEntry(sessionId, userTurnId, 'handled');
    } else if (turn.role === 'user') {
      if (isTerminalInputStatus(turn.status))
        this.clearTerminalUserTurnStatusWithoutEntry(sessionId, userTurnId);
      else
        await settleSessionInput(this, backend, sessionId, {
          inputId: userTurnId,
          status: 'handled',
        });
    }
    // Never move the last handled pointer back over a newer Rust or Node turn.
    if (
      meta?.processingUserMsgId === userTurnId &&
      (await this.getSessionMeta(sessionId))?.processingUserMsgId === userTurnId
    )
      await this.clearDispatchProcessing(sessionId);
    return true;
  }

  /**
   * Restart dispatch of an input a process end interrupted (its metadata claim survived
   * on this Machine). The input itself is never replayed: it settles as stopped, and
   * one new Lody-authored `continue` input follows unless the user already moved on.
   * Returns false when the input was not interrupted, so the caller fails it as before.
   * Spec: `specs/interrupted-turn-continuation.md`.
   */
  async continueInterruptedTurn(
    sessionId: SessionId,
    sessionDoc: SessionDocument,
    userTurnId: string
  ): Promise<boolean> {
    // Encrypted starts run only signed input; Lody cannot sign for the requester.
    if (this.deps.encryptedExecution) return false;
    const raw = await this.deps.workspaceDocument.repo.getDocMeta(getSessionRoomId(sessionId));
    const meta = raw?.meta as SessionMeta | undefined;
    if (!isTurnInterruptedByProcessEnd(meta, this.deps.machineId, userTurnId)) return false;
    const backend = await createSessionBackend(sessionDoc);
    const [interrupted, existing, queue] = await Promise.all([
      backend.readTurn(userTurnId),
      backend.readTurn(interruptedTurnContinuationId(userTurnId)),
      backend.getMessageQueue(),
    ]);
    const plan = planInterruptedTurnContinuation({
      interruptedTurnId: userTurnId,
      interruptedTurn: interrupted.state === 'ready' ? interrupted.turn : undefined,
      meta: raw && !isLoroRepoDocDeleted(raw) ? meta : undefined,
      queuedInputCount: queue.length,
      continuationExists: existing.state !== 'missing',
      timestamp: new Date(getServerNow()).toISOString(),
    });
    await this.markDispatchCancelled(sessionId, sessionDoc, userTurnId);
    await setTurnIdle(sessionDoc, userTurnId);
    this.deps.logger.info(
      `[${sessionId}] Interrupted Turn ${userTurnId}: ${plan.kind === 'continue' ? 'continuing' : `not continued (${plan.reason})`}`
    );
    if (plan.kind === 'continue') {
      await backend.appendUserTurn(plan.entry);
      this.onInboxReleased?.(sessionId);
    }
    return true;
  }

  /**
   * Fail a still-pending user turn whose Inbox input already ended in an earlier
   * execution. Lody never replays such an input, so the user resends instead.
   */
  private async retireEndedInboxInputTurn(
    sessionId: SessionId,
    sessionDoc: SessionDocument,
    userTurnId: string
  ): Promise<void> {
    const read = await (await createSessionBackend(sessionDoc)).readTurn(userTurnId);
    if (
      read.state === 'ready' &&
      (read.turn.role !== 'user' || isTerminalInputStatus(read.turn.status))
    ) {
      return;
    }
    await this.recordKnownChatFailure({
      sessionId,
      sessionDoc,
      userTurnId,
      reason: 'turn_pre_prompt_failed',
      message:
        'This message was not started because an earlier attempt to run it already ended. ' +
        'Lody does not replay messages automatically; send it again to retry.',
    });
  }

  private formatMemoryPressureFailureMessage(result: MemoryPressureEvictionResult): string {
    // macOS decides from the kernel's own pressure level, not from a byte budget. Quoting
    // "N MB available / M MB required" there would state a threshold that was never applied.
    if (result.pressureReason === 'darwin_pressure_critical') {
      return (
        'The machine is at critical memory pressure — macOS is reclaiming memory and ' +
        'terminating processes to keep up. The turn was not started; free memory and retry.'
      );
    }

    const mb = (bytes: number) => `${Math.round(bytes / 1024 / 1024)}MB`;

    // Windows refuses on commit only, and only once the page file can no longer grow. Quoting
    // physical availability there would name a number that was not the reason.
    if (
      result.effectiveAvailableCommitBytes !== undefined &&
      result.commitRefusalFloorBytes !== undefined
    ) {
      return (
        'The machine has run out of committable memory: ' +
        `${mb(result.availableCommitBytes ?? 0)} below the commit limit plus ` +
        `${mb(result.commitGrowthBytes ?? 0)} the page file can still grow, under the ` +
        `${mb(result.commitRefusalFloorBytes)} minimum. The turn was not started; close some ` +
        'programs, or let Windows manage the page file size (or raise its maximum), and retry.'
      );
    }

    const availableMb = mb(result.availableMemoryBytes);
    // Deliberately NOT "required to start a turn": the threshold is a safety margin the machine
    // should keep free, not a measurement of what a turn costs. Quoting it as a requirement sent
    // people hunting for 2.6GB that nothing was ever going to allocate.
    const marginMb = mb(result.thresholdBytes);

    // Under a cgroup, one total explains nothing — the operator needs to see which term is
    // binding, and how much of `memory.current` is just page cache.
    const cgroup = result.cgroup;
    if (cgroup) {
      const hostText =
        result.hostAvailableBytes !== undefined
          ? `host available ${mb(result.hostAvailableBytes)}, `
          : '';
      const stallText =
        cgroup.psiSomeAvg10 !== null
          ? `stalled ${cgroup.psiSomeAvg10}% of the last 10s on reclaim`
          : 'PSI unavailable; hard headroom is below the floor';
      return (
        `The machine is under memory pressure and ${stallText}. ` +
        `cgroup ${cgroup.path}: ${mb(cgroup.currentBytes)} of ${mb(cgroup.maxBytes)} used, ` +
        `${mb(cgroup.hardHeadroomBytes)} unused plus ${mb(cgroup.reclaimableBytes)} reclaimable ` +
        `cache/slab; ${hostText}safety margin ${marginMb}. ` +
        'The turn was not started; free memory and retry.'
      );
    }

    return (
      `The machine is under memory pressure (${availableMb} available, ` +
      `safety margin ${marginMb}). The turn was not started; ` +
      'free memory and retry.'
    );
  }

  /**
   * Opens one Session with bounded recovery for temporary system failures and
   * degraded ACP startups (empty model select or missing model catalog).
   * Clones `config` before every `createSession` call because `SessionManager`
   * mutates `config.env` in place, and only publishes capabilities when healthy.
   */
  private openSessionWithRecovery(options: {
    readonly sessionId: SessionId;
    readonly runtime: TurnRuntimeState;
    readonly config: SessionConfig;
    readonly createOptions?: Parameters<SessionManager['createSession']>[1];
    readonly retryTransientErrors: boolean;
    readonly retryDegradedStartup: boolean;
    readonly publishCapabilities?: boolean;
    readonly trackPendingSession: VisibleSessionTurnContext['trackPendingSession'];
    readonly bindSession: VisibleSessionTurnContext['bindSession'];
    readonly abortIfCancelled: VisibleSessionTurnContext['abortIfCancelled'];
  }): Effect.Effect<
    | { readonly status: 'healthy'; readonly session: ISession }
    | {
        readonly status: 'quarantined';
        readonly session: ISession;
        readonly reason: DegradedAcpStartupReason;
      },
    unknown,
    never
  > {
    const self = this;
    const { sessionId, runtime } = options;
    const baseConfig: SessionConfig = { ...options.config };
    const attempts = SESSION_START_RETRY_DELAYS_MS.length + 1;

    const makeAttemptConfig = (forceResume: boolean): SessionConfig => ({
      ...baseConfig,
      ...(forceResume ? { resume: true } : {}),
    });

    const waitForStartRetry = (
      delayMs: number,
      presenceDetail: string,
      onWait: (waitMs: number) => void
    ): Effect.Effect<void, unknown, never> =>
      Effect.gen(function* () {
        const waitMs = jitterSessionStartRetryDelay(delayMs, yield* Random.next);
        onWait(waitMs);
        if (self.turnControl.get(sessionId)?.data === runtime) {
          self.deps.setSessionActivePresencePhase(sessionId, 'initializing', presenceDetail);
        }
        yield* Effect.sleep(waitMs);
        yield* options.abortIfCancelled();
      });

    const attemptOpen = (
      index: number,
      forceResume: boolean
    ): Effect.Effect<ISession, unknown, never> =>
      Effect.suspend(() => {
        // Each attempt reports its own steps; a stale one would misname a failure
        // that happens before the next report and choose the wrong retry mode.
        runtime.startStage = undefined;
        const attemptConfig = makeAttemptConfig(forceResume);
        return options.trackPendingSession(
          () =>
            options.createOptions !== undefined
              ? self.deps.sessionManager.createSession(attemptConfig, options.createOptions)
              : self.deps.sessionManager.createSession(attemptConfig),
          { terminateOnCancel: true }
        );
      }).pipe(
        Effect.catch((error) => {
          const delayMs = options.retryTransientErrors
            ? SESSION_START_RETRY_DELAYS_MS[index]
            : undefined;
          const mode = sessionStartRetryMode(
            runtime.startStage,
            baseConfig.resume === true || forceResume
          );
          if (
            delayMs === undefined ||
            mode === 'none' ||
            runtime.cancelRequested ||
            runtime.initializationStalled ||
            !isTransientSessionStartError(error) ||
            hadIncompleteStartCleanup(error)
          ) {
            return Effect.fail(error);
          }
          return Effect.gen(function* () {
            const failure = describeSessionStartFailure(
              runtime.startStage,
              formatReportedError(error)
            );
            if (!takeSessionStartRetry(self.startRetryStartedAt, yield* Clock.currentTimeMillis)) {
              self.deps.logger.warn(
                `[${sessionId}] Session start hit a temporary system error (${failure}); not retrying because this daemon's start retry budget is spent`
              );
              return yield* Effect.fail(error);
            }
            yield* waitForStartRetry(delayMs, 'Retrying after a temporary system error', (waitMs) =>
              self.deps.logger.warn(
                `[${sessionId}] Session start hit a temporary system error (${failure}); starting attempt ${index + 2} of ${attempts} in ${waitMs}ms`
              )
            );
            return yield* attemptOpen(index + 1, forceResume || mode === 'resume');
          });
        })
      );

    const classifyStartup = async (target: ISession): Promise<DegradedAcpStartupReason | null> => {
      const live = target.getAcpCapabilities?.();
      if (!live) return null;
      if (hasEmptyModelSelectOption(live.configOptions)) {
        return 'empty_model_select_option';
      }
      if (hasUsableAcpModelCatalog(live)) {
        return null;
      }
      let cached: AcpCapabilityCacheEntry | undefined;
      if (baseConfig.agentConfigId) {
        try {
          cached = await self.deps.workspaceDocument.getAcpCapabilities(
            self.deps.machineId,
            baseConfig.agentConfigId
          );
        } catch (error) {
          self.deps.logger.debug(
            `[${sessionId}] Failed to read cached ACP capabilities for startup check: ${formatErrorMessage(error)}`
          );
        }
      }
      return classifyDegradedAcpStartup({
        live,
        cached,
        cliType: baseConfig.agentCliType,
        agentType: baseConfig.agentType,
        sourceVersion: target.getAcpCapabilitySourceVersion?.() ?? null,
        requestedModelId: resolveConfiguredModelId(baseConfig),
      });
    };

    const finalize = (
      session: ISession,
      reason: DegradedAcpStartupReason | null
    ):
      | { readonly status: 'healthy'; readonly session: ISession }
      | {
          readonly status: 'quarantined';
          readonly session: ISession;
          readonly reason: DegradedAcpStartupReason;
        } => {
      if (reason) {
        self.quarantinedSessions.set(session, reason);
        return { status: 'quarantined', session, reason };
      }
      if (options.publishCapabilities) {
        self.scheduleCreatedSessionCapabilityUpdate(session, baseConfig);
      }
      return { status: 'healthy', session };
    };

    return Effect.gen(function* () {
      const firstSession = yield* attemptOpen(0, false);
      options.bindSession(firstSession);
      yield* options.abortIfCancelled({ terminateSession: true });

      const firstReason = yield* self.tryPromise(() => classifyStartup(firstSession));
      if (!firstReason) {
        return finalize(firstSession, null);
      }
      if (
        !options.retryDegradedStartup ||
        runtime.cancelRequested ||
        runtime.initializationStalled ||
        !takeSessionStartRetry(self.startRetryStartedAt, yield* Clock.currentTimeMillis)
      ) {
        self.deps.logger.warn(
          `[${sessionId}] ACP startup returned degraded capabilities (reason=${firstReason}); quarantining session for post-turn retirement without retry`
        );
        return finalize(firstSession, firstReason);
      }

      // Retire attempt 1 before sleeping; if retirement fails or times out, never spawn an
      // overlapping replacement process. On timeout, abort the turn via `releaseFailure` so
      // `releaseVisibleTurn` detaches and runs bounded background recovery instead of sending
      // a prompt to a half-terminated event-detached process.
      const retiredFirst = yield* self
        .tryPromise(() =>
          self.retireSessionBounded(
            firstSession,
            'Degraded ACP startup attempt 1 retirement timed out'
          )
        )
        .pipe(
          Effect.map(() => 'retired' as const),
          Effect.catch((error) => {
            if (error instanceof DegradedRetirementTimeoutError) {
              self.deps.logger.warn(
                `[${sessionId}] Timed out retiring degraded ACP startup attempt 1; aborting turn for bounded background recovery: ${formatErrorMessage(error)}`
              );
              runtime.releaseFailure ??= error;
              return Effect.fail(error);
            }
            self.deps.logger.warn(
              `[${sessionId}] Failed to retire degraded ACP startup attempt 1; keeping it quarantined without spawning an overlapping replacement: ${formatErrorMessage(error)}`
            );
            return Effect.succeed('failed' as const);
          })
        );
      if (retiredFirst === 'failed') {
        return finalize(firstSession, firstReason);
      }
      if (runtime.session === firstSession) {
        runtime.session = undefined;
      }
      yield* waitForStartRetry(
        DEGRADED_ACP_STARTUP_RETRY_DELAY_MS,
        'Retrying after an incomplete agent startup',
        (waitMs) =>
          self.deps.logger.warn(
            `[${sessionId}] ACP startup returned degraded capabilities (reason=${firstReason}); retiring attempt 1 and retrying once in ${waitMs}ms`
          )
      );

      // Force `resume: true` so a new Session retry never re-runs worktree setup.
      const replacement = yield* attemptOpen(0, baseConfig.resume !== true);
      options.bindSession(replacement);
      yield* options.abortIfCancelled({ terminateSession: true });
      const secondReason = yield* self.tryPromise(() => classifyStartup(replacement));
      if (secondReason) {
        self.deps.logger.warn(
          `[${sessionId}] ACP startup retry still returned degraded capabilities (reason=${secondReason}); continuing turn and quarantining session for post-turn retirement`
        );
      } else {
        self.deps.logger.info(
          `[${sessionId}] ACP startup recovered healthy capabilities after retrying degraded attempt 1 (reason=${firstReason})`
        );
      }
      return finalize(replacement, secondReason);
    });
  }

  private retireSessionBounded(session: ISession, timeoutMessage: string): Promise<void> {
    const retirePromise = this.deps.sessionManager.retireSessionForReconfiguration
      ? this.deps.sessionManager.retireSessionForReconfiguration(session)
      : session.terminate(true);
    // Avoid unhandled rejection if the underlying retirement rejects after timing out.
    void retirePromise.catch(() => {});
    return withTimeout(
      retirePromise,
      TURN_BUDGETS.agentCleanupMs,
      new DegradedRetirementTimeoutError(timeoutMessage)
    );
  }

  private hasAnyNativeWork(session: ISession): boolean {
    if (session.hasLiveAgentProcess?.() === false) return false;
    try {
      const work = session.agentClient?.getNativeWork?.();
      return work === 'running' || work === 'requires_action' || work === 'background';
    } catch {
      return false;
    }
  }

  private scheduleQuarantinedRetirementWhenIdle(
    sessionId: SessionId,
    session: ISession,
    reason: DegradedAcpStartupReason,
    own: (work: Promise<unknown>) => void
  ): void {
    const sessionManager = this.deps.sessionManager;
    if (sessionManager.getSession(sessionId) !== session) return;
    if (!this.hasAnyNativeWork(session)) {
      own(this.retireQuarantinedSession(sessionId, session, reason));
      return;
    }
    if (
      this.quarantinedRetirementWatchers.has(session) ||
      typeof sessionManager.on !== 'function' ||
      typeof sessionManager.off !== 'function'
    ) {
      return;
    }
    this.quarantinedRetirementWatchers.add(session);
    const signal = this.completionPublicationAbort.signal;
    let disposed = false;
    const cleanup = () => {
      if (disposed) return;
      disposed = true;
      this.quarantinedRetirementWatchers.delete(session);
      sessionManager.off('onNativeWorkChanged', onChanged);
      sessionManager.off('exit', onEnded);
      sessionManager.off('terminated', onEnded);
      signal.removeEventListener('abort', cleanup);
    };
    const evaluate = () => {
      if (disposed || signal.aborted || sessionManager.getSession(sessionId) !== session) {
        cleanup();
        return;
      }
      if (!this.turnControl.get(sessionId) && !this.hasAnyNativeWork(session)) {
        cleanup();
        own(this.retireQuarantinedSession(sessionId, session, reason));
      }
    };
    const onChanged = (changed: SessionId) => {
      if (changed !== sessionId) return;
      queueMicrotask(evaluate);
    };
    const onEnded = (event: { sessionId: SessionId }) => {
      if (event.sessionId === sessionId) cleanup();
    };
    sessionManager.on('onNativeWorkChanged', onChanged);
    sessionManager.on('exit', onEnded);
    sessionManager.on('terminated', onEnded);
    signal.addEventListener('abort', cleanup, { once: true });
    if (
      signal.aborted ||
      sessionManager.getSession(sessionId) !== session ||
      !this.hasAnyNativeWork(session)
    ) {
      queueMicrotask(evaluate);
    }
  }

  private async retireQuarantinedSession(
    sessionId: SessionId,
    session: ISession,
    reason: DegradedAcpStartupReason,
    runtime?: TurnRuntimeState
  ): Promise<void> {
    this.deps.logger.warn(
      `[${sessionId}] Retiring session after turn because ACP startup was degraded (reason=${reason})`
    );
    try {
      await this.retireSessionBounded(session, 'Degraded ACP session retirement timed out');
    } catch (error) {
      this.deps.logger.warn(
        `[${sessionId}] Failed to retire degraded ACP session after turn: ${formatErrorMessage(error)}`
      );
      if (runtime) {
        // Delegate detach, stop-failure reporting, bounded background recovery, and slot release
        // to `releaseVisibleTurn` so a hung cleanup never pins the turn slot.
        runtime.releaseFailure ??= error;
        return;
      }
      this.deps.sessionManager.detachSession?.(session);
      const termPromise = session.terminate(true);
      void termPromise.catch(() => {});
      const cleanup = withTimeout(
        termPromise,
        TURN_BUDGETS.agentCleanupMs,
        'Deferred degraded ACP session cleanup timed out'
      )
        .catch((cleanupError: unknown) => {
          this.deps.logger.warn(
            `[${sessionId}] Background cleanup of degraded ACP session incomplete: ${formatErrorMessage(cleanupError)}`
          );
        })
        .finally(() => {
          this.ownedWork.delete(cleanup);
          daemonLossObserver.changed();
        });
      this.ownedWork.add(cleanup);
    }
  }

  private recordKnownChatFailureAndHaltEffect(options: {
    sessionId: SessionId;
    sessionDoc: SessionDocument;
    userTurnId?: string;
    reason: ChatFailedReason;
    code?: string;
    message: string;
  }): Effect.Effect<never, unknown, never> {
    return this.tryPromise(() => this.recordKnownChatFailure(options)).pipe(
      Effect.flatMap(() =>
        Effect.fail(new SessionTurnHalted({ sessionId: options.sessionId, reason: options.reason }))
      )
    );
  }

  private async markCancelledUserTurnBeforeOwner(options: {
    sessionId: SessionId;
    sessionDoc: SessionDocument;
    userTurnId?: string;
  }): Promise<boolean> {
    if (!(await this.isUserTurnCancelled(options.sessionDoc, options.userTurnId))) {
      return false;
    }
    await setTurnIdle(options.sessionDoc, options.userTurnId);
    await this.markDispatchCancelled(options.sessionId, options.sessionDoc, options.userTurnId);
    return true;
  }

  private async handleVisibleTurnUnhandledError(options: {
    sessionId: SessionId;
    sessionDoc: SessionDocument;
    userTurnId?: string;
    runtime: TurnRuntimeState;
    error: unknown;
    code: string;
    describe: (error: unknown) => string;
    onUnhandledError?: (error: unknown) => Promise<void>;
  }): Promise<void> {
    try {
      await this.recordPrePromptFailure(
        options.sessionId,
        options.sessionDoc,
        options.runtime,
        options.error
      );
    } catch (noticeError) {
      this.deps.logger.warn(
        `[${options.sessionId}] Failed to record pre-prompt failure notice: ${formatErrorMessage(noticeError)}`
      );
    }

    if (options.runtime.session) {
      // A best-effort observation must not delay publishing the turn failure.
      void this.deps.syncSessionBranchName(options.sessionId, options.runtime.session);
    }
    this.deps.logger.error(options.describe(options.error), options.error);
    let markedFailed = false;
    const markFailedOnce = async () => {
      if (!options.userTurnId || markedFailed) return;
      markedFailed = true;
      try {
        await this.settleDispatch(
          options.sessionId,
          options.sessionDoc,
          options.userTurnId,
          'failed'
        );
      } catch (error) {
        if (!options.runtime.settlement?.decision) throw error;
        this.deps.logger.warn(
          `[${options.sessionId}] Failed turn needs history repair: ${formatErrorMessage(error)}`
        );
      }
    };
    try {
      await this.handleTurnError(options.sessionId, options.sessionDoc, options.error, {
        recordFallbackFailure:
          !options.runtime.prePromptFailureRecorded && !options.runtime.cancelRequested,
        afterNoticeRecorded: markFailedOnce,
        promptStarted: options.runtime.promptStarted,
      });
    } finally {
      await markFailedOnce();
    }
    options.runtime.failureFinalized = true;
    await options.onUnhandledError?.(options.error);
  }

  private async finalizeHaltedTurn(options: {
    sessionId: SessionId;
    sessionDoc: SessionDocument;
    turnId: string;
    reason: ChatFailedReason;
  }): Promise<void> {
    try {
      await this.handleTurnError(options.sessionId, options.sessionDoc);
    } catch (error) {
      this.deps.logger.warn(
        `[${options.sessionId}] Failed to finalize halted turn ${options.turnId} (${options.reason}): ${formatErrorMessage(error)}`
      );
    }
  }

  private async prepareLocalProjectBranch(options: {
    project: Extract<ProjectRef, { kind: 'local' }>;
    workdir: string;
    branch?: string;
    newBranch?: string;
    onBaseRefResolved?: (baseRef: string) => Promise<void>;
  }): Promise<{ executionBranch: string; baseRef?: string }> {
    const { project, workdir, branch, newBranch } = options;

    if (newBranch && project.useWorktree !== true) {
      let resolvedBaseRef: string | undefined;
      if (branch) {
        try {
          resolvedBaseRef = (
            await localProjectsLegacy.resolveLocalProjectBranchAtRootPath(workdir, branch, {
              preferLocalOnCollision: true,
            })
          ).refName;
        } catch (error) {
          if (
            error instanceof Error &&
            (error.name === 'LocalProjectNotGitRepositoryError' ||
              error.message.includes('not a git repository'))
          ) {
            throw new Error(`Local project is not a git repository: ${project.localProjectId}`, {
              cause: error,
            });
          }
          throw error;
        }
        await options.onBaseRefResolved?.(resolvedBaseRef);
      }
      const created = await localProjectsLegacy.createAndCheckoutLocalProjectBranchAtRootPath(
        workdir,
        newBranch,
        resolvedBaseRef
      );
      return {
        executionBranch: created.currentBranch,
        baseRef: resolvedBaseRef ?? created.baseRef,
      };
    }

    if (!branch) {
      throw new Error('Branch is required for local project branch preparation');
    }

    // Resolve the target branch directly instead of calling
    // `getLocalProjectGitStateAtRootPath`, which enumerates every branch in the
    // repository and probes GitHub remotes only to discard them.
    let resolvedBranch: Awaited<
      ReturnType<typeof localProjectsLegacy.resolveLocalProjectBranchAtRootPath>
    >;
    try {
      resolvedBranch = await localProjectsLegacy.resolveLocalProjectBranchAtRootPath(
        workdir,
        branch,
        {
          preferLocalOnCollision: true,
        }
      );
    } catch (error) {
      if (
        error instanceof Error &&
        (error.name === 'LocalProjectNotGitRepositoryError' ||
          error.message.includes('not a git repository'))
      ) {
        throw new Error(`Local project is not a git repository: ${project.localProjectId}`, {
          cause: error,
        });
      }
      throw error;
    }

    // Persist the namespace decision before checkout can create a same-named
    // local tracking branch. A process exit after checkout must not make the
    // durable metadata reinterpret the selector against a different ref set.
    await options.onBaseRefResolved?.(resolvedBranch.refName);

    if (project.useWorktree === true) {
      return {
        executionBranch: resolvedBranch.refName,
        baseRef: resolvedBranch.refName,
      };
    }
    if (resolvedBranch.kind === 'local') {
      const currentBranch =
        await localProjectsLegacy.getLocalProjectCurrentBranchNameAtRootPath(workdir);
      if (currentBranch === resolvedBranch.branchName) {
        return { executionBranch: resolvedBranch.branchName, baseRef: resolvedBranch.refName };
      }
    }

    return {
      executionBranch: (
        await localProjectsLegacy.checkoutLocalProjectBranchAtRootPath(
          workdir,
          createLocalProjectBranchSelector(resolvedBranch)
        )
      ).currentBranch,
      baseRef: resolvedBranch.refName,
    };
  }

  /**
   * Workdir lookup for turn dispatch. A session dispatch can land before the
   * machine Flock doc's first remote sync (cold start, restarted worker), when
   * the local-project row only exists in the cloud — a single read would kill
   * the turn with a spurious "Local project not found in workspace" notice, so
   * misses pull the Flock doc and retry briefly (see
   * resolveWorkspaceLocalProjectRootPathWithRetry).
   *
   * The pull goes through the coordinator's `syncNow`, which dedupes onto any
   * in-flight sync and, on failure, marks the coordinator dirty and arms its
   * own retry loop — for a pure-reader machine that dirty flag is what keeps
   * the flock room's rejoin alive. The per-attempt wait is bounded caller-side
   * (`syncTimeoutMs` in the helper), so an inherited long sync cannot stall
   * the turn beyond ~4 × (1.5s + 400ms).
   */
  private resolveLocalProjectWorkdirForTurn(
    localProjectId: LocalProjectId
  ): Promise<string | null> {
    return resolveWorkspaceLocalProjectRootPathWithRetry(
      this.deps.workspaceDocument.repo,
      this.deps.workspaceId,
      this.deps.machineId,
      localProjectId,
      {
        verifyProjectIdentity: this.deps.workspaceDocument.isEncryptedWorkspace?.() === true,
        requestSync: () =>
          this.deps.workspaceDocument.syncMachineFlockDoc(this.deps.machineId, {
            reason: 'session-local-project-resolve',
            timeoutMs: readLocalProjectRootResolveSyncTimeoutMs(),
          }),
        onRetry: (attempt, maxAttempts) =>
          this.deps.logger.debug(
            `Local project ${localProjectId} not visible in machine Flock yet; ` +
              `pulling machine Flock and retrying (attempt ${attempt}/${maxAttempts})`
          ),
      }
    );
  }

  private async recordTurnFailure(
    ...args: Parameters<SessionExecutionServiceDeps['recordChatFailure']>
  ) {
    const [doc, reason, message, code, meta] = args;
    const settlement = this.turnControl.get(doc.sessionId)?.data.settlement;
    const decision = settlement?.decision;
    if (!settlement || !decision) return this.deps.recordChatFailure(...args);
    if (decision.status !== 'failed' && decision.status !== 'delivery_unknown') return;
    await this.deps.awaitTurnHistoryGate?.(doc.sessionId);
    // A detailed live notice can precede the usual dispatch retirement.
    // Commit the input verdict first so a retained outcome also wins here.
    const settled = await this.setTerminalUserTurnStatus(
      doc.sessionId,
      doc,
      decision.inputId,
      decision.status
    );
    if (settled?.status !== decision.status) return;
    await settlement.port.ensureFailureNotice(
      decision,
      buildChatFailureNotice(reason, message, code, meta, decision)
    );
  }

  private async handleTurnError(
    sessionId: SessionId,
    sessionDoc: SessionDocument,
    error?: unknown,
    options?: {
      readonly recordFallbackFailure?: boolean;
      readonly afterNoticeRecorded?: () => Promise<void>;
      readonly promptStarted?: boolean;
    }
  ): Promise<void> {
    const acpError = error ? parseACPError(error) : null;
    const providerDisconnected = error ? isAgentDisconnectedError(error) : false;
    const active = this.turnControl.get(sessionId);
    const turnId = active?.turnId;
    const userTurnId = active?.data.userTurnId;
    const tryRecordChatFailure = async (
      reason: ChatFailedReason,
      message: string,
      code?: ChatFailedCode,
      meta?: { resetAt?: string; resetAtEpochSeconds?: number }
    ) => {
      try {
        if (code === undefined && meta === undefined) {
          await this.recordTurnFailure(sessionDoc, reason, message);
        } else if (meta === undefined) {
          await this.recordTurnFailure(sessionDoc, reason, message, code);
        } else {
          await this.recordTurnFailure(sessionDoc, reason, message, code, meta);
        }
      } catch (noticeError) {
        this.deps.logger.warn(
          `[${sessionId}] Failed to record chat_failed notice (${reason}): ${formatErrorMessage(noticeError)}`
        );
      }
    };
    let terminateAfterFinalize: { readonly force: boolean; readonly label: string } | null = null;

    if (error) {
      if (acpError) {
        const failureReason = mapACPErrorToFailureReason(acpError);
        const userMessage = getACPErrorUserMessage(acpError);
        const recordedMessage =
          failureReason === 'agent_disconnected'
            ? 'The agent process disconnected unexpectedly. Please try again.'
            : userMessage;

        this.deps.logger.warn(
          `[${sessionId}] ACP error occurred (code=${acpError.code} reason=${failureReason}): ${userMessage}`
        );

        this.captureTurnFailed(sessionId, turnId, failureReason, true);
        // Quota failures may name the window's reset instant; persisting it in
        // the notice lets the UI count down and align the automatic retry with
        // the reset instead of hammering a still-exhausted quota.
        const resetAt =
          failureReason === 'acp_quota_exhausted' ? extractCapacityResetAt(error) : undefined;
        await tryRecordChatFailure(
          failureReason,
          recordedMessage,
          getACPErrorFailureCode(error),
          resetAt ? { resetAt } : undefined
        );

        if (shouldTerminateOnACPError(acpError, failureReason)) {
          // Expired credentials leave a healthy agent process behind, so close
          // its ACP session before killing it: adapters that flush their
          // transcript on `session/close` would otherwise lose the artifact
          // `loadSession` needs, and the next turn — after the user signs back
          // in — would have nothing left to resume into. Every other
          // terminating error means a wedged or disposed connection, where a
          // graceful close only stalls the teardown, so those stay forced.
          terminateAfterFinalize = {
            force: failureReason !== 'acp_auth_required',
            label: `ACP error (code=${acpError.code})`,
          };
        }
      } else if (providerDisconnected) {
        this.deps.logger.warn(
          `[${sessionId}] Agent disconnected during chat, terminating session for clean restart`
        );

        this.captureTurnFailed(sessionId, turnId, 'agent_disconnected', true);
        await tryRecordChatFailure(
          'agent_disconnected',
          'The agent process disconnected unexpectedly. Please try again.'
        );
        terminateAfterFinalize = { force: true, label: 'disconnected session' };
      } else if (options?.recordFallbackFailure) {
        const rawText =
          error instanceof Error
            ? error.message.trim() || error.name
            : typeof error === 'string'
              ? error
              : '';
        const fallbackMessage = redactFailureDetail(rawText) || 'Turn execution failed.';
        this.captureTurnFailed(sessionId, turnId, 'acp_unknown_error', false);
        await tryRecordChatFailure('acp_unknown_error', fallbackMessage);
      } else {
        this.deps.logger.debug(
          `[${sessionId}] Turn error was not an ACP or disconnection error, not recording to history`
        );
      }
    }

    try {
      await options?.afterNoticeRecorded?.();
      try {
        await this.deps.turnFinalization.finalizeACPState(sessionId, turnId, 'error');
      } catch (finalizationError) {
        // The normal path fails on unfinished history. Error settlement must still
        // run independent status, failure attention and release bookkeeping.
        this.deps.logger.warn(
          `[${sessionId}] Failed to finalize error history: ${formatErrorMessage(finalizationError)}`
        );
      }
      await this.runWorkspaceFinalization(sessionId, turnId ?? '', (signal) =>
        this.persistTurnDiffsAndFlushUsage(sessionId, turnId, signal)
      );
    } finally {
      if (terminateAfterFinalize) {
        this.deps.logger.debug(
          `[${sessionId}] Terminating session due to ${terminateAfterFinalize.label} (force=${terminateAfterFinalize.force})`
        );
        try {
          await this.deps.sessionManager.terminateSession(sessionId, terminateAfterFinalize.force);
        } catch (terminateError) {
          this.deps.logger.debug(
            `[${sessionId}] Failed to terminate session after ${terminateAfterFinalize.label}: ${formatErrorMessage(terminateError)}`
          );
        }
      }
    }

    const activeTurn = this.turnControl.get(sessionId);
    const shouldRefreshCodeCollab =
      options?.promptStarted ?? (activeTurn?.data ? activeTurn.data.promptStarted : true);
    // Pre-prompt failures (e.g. ACP startup failed before the agent ever ran)
    // cannot have changed workspace files; match finalizeCancelledTurn and skip
    // an expensive full directory scan on startup failure.
    if (shouldRefreshCodeCollab) {
      await this.runWorkspaceFinalization(
        sessionId,
        activeTurn?.turnId ?? '',
        (signal) =>
          this.deps.turnFinalization.refreshCodeCollabSharedState?.(sessionId, signal) ??
          Promise.resolve()
      );
    }
    await sessionDoc.waitUntilSynced();
    // Bound failure retirement commits idle and the claim together. The
    // recovery receipt survives if that write failed.
    if (!options?.afterNoticeRecorded || !activeTurn?.data.settlement?.decision)
      await setTurnIdle(sessionDoc, userTurnId);
  }

  private refreshCodeCollabSharedStateAfterTurn(sessionId: SessionId): void {
    const refresh = this.deps.turnFinalization.refreshCodeCollabSharedState;
    if (!refresh) {
      return;
    }
    // The Code Collab service owns cancellation, deadlines and publication repair.
    // This inactive-Stop refresh owns no turn lease.
    void Promise.resolve()
      .then(() => refresh(sessionId))
      .catch((error: unknown) => {
        this.deps.logger.debug(
          `[${sessionId}] Failed to refresh Code Collab v2 shared state after turn: ${formatErrorMessage(error)}`
        );
      });
  }

  private async persistCodeCollabTurnDiffsAfterACPFinalization(
    sessionId: SessionId,
    turnId: string | undefined,
    signal: AbortSignal
  ): Promise<void> {
    const persist = this.deps.turnFinalization.persistCodeCollabTurnDiffs;
    if (!persist || !turnId) {
      return;
    }
    try {
      signal.throwIfAborted();
      await persist(sessionId, turnId, signal);
    } catch (error) {
      this.deps.logger.warn(
        `[${sessionId}] Failed to persist Code Collab v2 turn diff evidence: ${formatErrorMessage(error)}`
      );
    }
  }

  /**
   * Publish `workspaceDirty` / `workspaceUnpushed` at most once per turn.
   *
   * A cancelled turn reaches this from `finalizeTurn`'s bail-out AND from
   * `finalizeCancelledTurnEffect` (the `acquireRelease` handler runs for every
   * cancelled turn), so without the shared latch a single Stop spawns both git
   * probes twice and rewrites the same values. `syncWorkspaceGitState` swallows
   * its own failures, so no caller needs to guard this.
   */
  private async syncWorkspaceGitStateOnce(
    sessionId: SessionId,
    turnId: string,
    session: ISession,
    signal?: AbortSignal
  ): Promise<void> {
    signal?.throwIfAborted();
    const runtime = this.getTurnRuntime(sessionId, turnId);
    if (runtime?.workspaceGitStateSynced) {
      return;
    }
    if (runtime) {
      runtime.workspaceGitStateSynced = true;
    }
    await this.runTurnFinalizationStage(sessionId, turnId, 'syncWorkspaceGitState', async () => {
      await this.deps.syncSessionBranchName(sessionId, session, signal);
      signal?.throwIfAborted();
      await this.deps.turnFinalization.syncWorkspaceGitState(sessionId, session, signal);
    });
  }

  private async runTurnFinalizationStage<T>(
    sessionId: SessionId,
    turnId: string,
    stage: string,
    run: () => Promise<T>,
    signal?: AbortSignal
  ): Promise<T> {
    const span = startTraceSpan(this.deps.logger, 'execution.finalization_stage', {
      sessionId,
      turnId,
      stage,
    });
    const startedAtMs = Date.now();
    try {
      signal?.throwIfAborted();
      const result = await run();
      signal?.throwIfAborted();
      span.end();
      return result;
    } catch (error) {
      span.fail(error);
      throw error;
    } finally {
      const durationMs = Date.now() - startedAtMs;
      if (durationMs >= TURN_FINALIZATION_STAGE_WARN_MS) {
        this.deps.logger.warn(
          `[${sessionId}] Turn finalization stage slow turnId=${turnId} stage=${stage} durationMs=${durationMs}`
        );
      }
    }
  }

  private async persistTurnDiffsAndFlushUsage(
    sessionId: SessionId,
    turnId: string | undefined,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted();
    await this.runTurnFinalizationStage(
      sessionId,
      turnId ?? '',
      'persistCodeCollabTurnDiffs',
      async () =>
        await this.persistCodeCollabTurnDiffsAfterACPFinalization(sessionId, turnId, signal)
    );
    signal.throwIfAborted();
    await this.runTurnFinalizationStage(sessionId, turnId ?? '', 'flushSessionUsage', async () => {
      await this.deps.turnFinalization.flushSessionUsage(sessionId);
    });
  }

  private async finalizeYieldedTurnOutput(
    runtime: TurnRuntimeState,
    sessionId: SessionId,
    turnId: string,
    continuedBy: string
  ): Promise<void> {
    await this.runTurnFinalizationStage(sessionId, turnId, 'finalizeACPState', async () => {
      await this.deps.turnFinalization.finalizeACPState(sessionId, turnId, undefined, continuedBy);
    });
    runtime.yieldedFinalization = runtime.yieldedFinalization
      .then(async () => {
        await this.runWorkspaceFinalization(sessionId, turnId, (signal) =>
          this.persistTurnDiffsAndFlushUsage(sessionId, turnId, signal)
        );
      })
      .catch((error: unknown) => {
        this.deps.logger.warn(
          `[${sessionId}] Yielded turn ${turnId} ancillary finalization failed: ${formatErrorMessage(error)}`
        );
      });
  }

  private async finalizeTurn(ctx: FinalizeTurnContext): Promise<void> {
    const { sessionId, sessionDoc, turnId } = ctx;
    const runtime = this.getTurnRuntime(sessionId, turnId);
    if (runtime)
      this.decideTurnHistory(
        runtime,
        ctx.stopReason === 'cancelled'
          ? 'canceled'
          : ctx.producedOutput === false
            ? 'failed'
            : 'handled'
      );
    const completedConfigId = ctx.session.getAgentIdentity?.()?.agentConfigId;
    if (completedConfigId) this.providerQuotaRefresh.invalidate(completedConfigId);
    await this.runTurnFinalizationStage(sessionId, turnId, 'finalizeACPState', () =>
      this.deps.turnFinalization.finalizeACPState(sessionId, turnId, ctx.stopReason)
    );
    const notificationRuntime = this.getTurnRuntime(sessionId, turnId);
    if (notificationRuntime)
      notificationRuntime.notificationOutcome =
        ctx.stopReason === 'cancelled'
          ? { kind: 'cancelled' }
          : ctx.producedOutput === false
            ? { kind: 'failed', code: 'no_agent_output' }
            : { kind: 'succeeded' };

    notificationRuntime?.afterRelease.push(async () => {
      this.clearTurnStarted(sessionId, turnId);
    });
    await this.runWorkspaceFinalization(
      sessionId,
      turnId,
      (signal) => this.finalizeTurnWorkspace(ctx, signal),
      ctx.abortSignal
    );
  }
  private async finalizeTurnWorkspace(
    ctx: FinalizeTurnContext,
    signal: AbortSignal
  ): Promise<void> {
    const { sessionId, session, sessionDoc, turnId, project } = ctx;
    const isTurnCancelled = ctx.isTurnCancelled ?? (() => false);
    const githubProject = resolveProjectGitHubRepo(project);
    const hasObservableRemote = Boolean(resolveProjectRemoteRepo(project));
    const stopIfTurnCancelled = async (stage: string): Promise<boolean> => {
      if (!isTurnCancelled() && !ctx.abortSignal?.aborted) {
        return false;
      }
      this.deps.logger.debug(
        `[${sessionId}] Turn ${turnId} was cancelled during ${stage}; skipping remaining completion post-processing`
      );
      // The rest of finalization is skipped, but the agent's edits are still on
      // disk. The dirty/unpushed flags are what raise the Info Bar's Commit &
      // Push, and nothing commits or pushes on the session's behalf, so an
      // interrupted turn that left stale `false`s here would hide real
      // unpublished work behind a PR that looks current.
      await this.syncWorkspaceGitStateOnce(sessionId, turnId, session, signal);
      await setTurnIdle(sessionDoc, ctx.userTurnId);
      this.deps.touchSession(sessionId);
      return true;
    };

    await this.persistTurnDiffsAndFlushUsage(sessionId, turnId, signal);

    if (await stopIfTurnCancelled('ACP finalization')) {
      return;
    }

    const branchName = await this.runTurnFinalizationStage(
      sessionId,
      turnId,
      'syncSessionBranchName',
      () => this.deps.syncSessionBranchName(sessionId, session, signal),
      signal
    );

    if (await stopIfTurnCancelled('branch synchronization')) {
      return;
    }

    if (githubProject) {
      try {
        await this.runTurnFinalizationStage(
          sessionId,
          turnId,
          'detectAndAssociatePR',
          async () =>
            await this.deps.turnFinalization.detectAndAssociatePR({
              sessionId,
              session,
              sessionDoc,
              project,
              branchName,
              signal,
            }),
          signal
        );
      } catch (error) {
        this.deps.logger.debug(`[${sessionId}] PR detection failed: ${formatErrorMessage(error)}`);
      }

      if (await stopIfTurnCancelled('PR detection')) {
        return;
      }
    }

    if (hasObservableRemote) {
      // No post-turn PR-poll hook: the reconciler's activity rule
      // (`lastMessageAt` within 10 min → high lane) already keeps this
      // session on the fast refresh cadence after a turn ends
      // (specs/pr-status-reconciler.md).

      await this.syncWorkspaceGitStateOnce(sessionId, turnId, session, signal);

      if (await stopIfTurnCancelled('Git state synchronization')) {
        return;
      }
    }

    await this.runTurnFinalizationStage(
      sessionId,
      turnId,
      'refreshCodeCollabSharedState',
      () =>
        this.deps.turnFinalization.refreshCodeCollabSharedState?.(sessionId, signal) ??
        Promise.resolve()
    );
    this.deps.logger.info(`Session chat completed: ${sessionId}`);

    this.deps.touchSession(sessionId);
  }

  private async acquireParentAdmission(
    runtime: TurnRuntimeState,
    doc: SessionDocument
  ): Promise<void> {
    if (runtime.releaseParentAdmission) return;
    const parentId = (await doc.getMetaState())?.parentSessionId;
    if (!parentId) return;
    if (this.rewriteBarrierSessions.has(parentId))
      throw new Error('Parent Session is changing; retry after it settles');
    this.childAdmissions.set(parentId, (this.childAdmissions.get(parentId) ?? 0) + 1);
    runtime.releaseParentAdmission = () => {
      const remaining = (this.childAdmissions.get(parentId) ?? 1) - 1;
      if (remaining) this.childAdmissions.set(parentId, remaining);
      else this.childAdmissions.delete(parentId);
    };
    // Re-read after claiming the parent: automatic archive cannot pass its
    // barrier until this child's actual execution owner releases the lease.
    const parent = await this.deps.workspaceDocument.repo.getDocMeta(getSessionRoomId(parentId));
    if (
      parent &&
      (isLoroRepoDocDeleted(parent) || (parent.meta as SessionMeta).isArchived === true)
    )
      throw new Error('Parent Session is archived');
  }

  private async runVisibleSessionTurn(
    options: VisibleSessionTurnOptions,
    body: (ctx: VisibleSessionTurnContext) => Effect.Effect<void, unknown, Scope.Scope>
  ): Promise<string> {
    const releaseAdmission = reserveMachineTurn();
    if (!releaseAdmission) return 'execution-deferred';
    const owned = this.runVisibleSessionTurnOwned(options, body);
    this.ownedWork.add(owned);
    try {
      return await owned;
    } finally {
      this.ownedWork.delete(owned);
      releaseAdmission();
      daemonLossObserver.changed();
    }
  }

  private async runVisibleSessionTurnOwned(
    options: VisibleSessionTurnOptions,
    body: (ctx: VisibleSessionTurnContext) => Effect.Effect<void, unknown, Scope.Scope>
  ): Promise<string> {
    if (this.machineIdentityRestoreSealed) return 'identity-restore-pending';
    const { sessionId, sessionDoc, userTurnId } = options;
    const assistantEntryParentTurnId = options.assistantEntryParentTurnId ?? userTurnId;
    const span = startTraceSpan(this.deps.logger, 'execution.visible_turn', {
      sessionId,
      ...(userTurnId ? { userTurnId } : {}),
      ...(options.dispatchSource ? { dispatchSource: options.dispatchSource } : {}),
    });
    let outcome = 'unknown';
    const releaseConflict = this.tryAcquireSessionRewriteConflictLease(sessionId);
    if (!releaseConflict) {
      outcome = 'rewrite-barrier';
      span.end({ outcome });
      return outcome;
    }
    const existingRuntime = this.turnControl.get(sessionId)?.data;
    if (existingRuntime) {
      releaseConflict();
      this.deps.logger.warn(
        `[${sessionId}] Prevented duplicate visible turn dispatch while turn ${existingRuntime.turnId} is active`
      );
      span.end({ outcome: 'duplicate', activeTurnId: existingRuntime.turnId });
      // The owning runtime is responsible for advancing dispatch metadata. Mutating it here
      // can mark a newer queued user turn handled before its actual execution starts.
      return 'duplicate';
    }

    const inbox = this.operationInbox;
    const invocation = options.invocation;
    if (invocation?.inputConfig._lodyAutomation) {
      try {
        const gate = this.deps.encryptedExecution;
        const evidence = gate
          ? await Effect.runPromise(
              gate.automationEvidence({
                workspaceId: this.deps.workspaceId,
                sessionId,
                userTurnId: invocation.sourceTurnId,
                requesterUserId: invocation.requesterUserId,
                inputConfig: invocation.inputConfig,
              })
            )
          : 'verified';
        if (evidence === 'pending') {
          releaseConflict();
          span.end({ outcome: 'execution-deferred' });
          return 'execution-deferred';
        }
        // Unverified input never reaches a rule; the start claim refuses it visibly.
        const admitted =
          evidence !== 'verified' ||
          (!!invocation.requesterUserId &&
            (await this.acceptAutomationInput({
              sessionId,
              turnId: invocation.sourceTurnId,
              userId: invocation.requesterUserId,
              config: invocation.inputConfig,
            })));
        if (
          this.automationCancelRequests.has(automationCancelKey(sessionId, invocation.sourceTurnId))
        ) {
          try {
            await this.abandonInboxInput(sessionId, invocation.sourceTurnId);
            await this.cancelUnstartedAutomationTurn(sessionId, invocation.sourceTurnId);
          } finally {
            releaseConflict();
          }
          span.end({ outcome: 'automation-input-cancelled' });
          return 'automation-input-cancelled';
        }
        if (!admitted) {
          releaseConflict();
          span.end({ outcome: 'automation-admission-blocked' });
          return 'automation-admission-blocked';
        }
      } catch (cause) {
        releaseConflict();
        span.end({ outcome: 'automation-admission-failed' });
        throw cause;
      }
    }
    try {
      if (
        inbox &&
        invocation?.requesterUserId &&
        !options.inboxBatch &&
        !invocation.inputConfig._lodyAutomation
      ) {
        const control = await sessionDoc.getDocState();
        const receipt = control?.humanInputReceipts?.[invocation.sourceTurnId];
        // Encrypted receipts carry a display label; the requester here is already verified.
        if (
          receipt &&
          (this.deps.encryptedExecution || receipt.userId === invocation.requesterUserId)
        )
          await this.acceptInboxHumanInput({
            sessionId,
            inputId: invocation.sourceTurnId,
            userId: invocation.requesterUserId,
            config: invocation.inputConfig,
          });
      }
    } catch (cause) {
      releaseConflict();
      span.end({ outcome: 'inbox-human-receipt-failed' });
      throw cause;
    }
    const inboxInput: InboxInput | undefined =
      inbox && invocation?.requesterUserId
        ? options.inboxBatch
          ? { ...options.inboxBatch, config: invocation.inputConfig }
          : {
              workspaceId: this.deps.workspaceId,
              sessionId,
              userId: invocation.requesterUserId,
              inputId: invocation.sourceTurnId,
              kind:
                this.operationInbox?.inputKind(
                  {
                    workspaceId: this.deps.workspaceId,
                    sessionId,
                    userId: invocation.requesterUserId,
                  },
                  invocation.sourceTurnId
                ) ?? 'task',
              config: invocation.inputConfig,
            }
        : undefined;
    try {
      if (
        inboxInput &&
        inboxInput.kind !== 'automatic' &&
        !(await this.acceptPublishedInput(inbox!, sessionDoc, inboxInput))
      ) {
        releaseConflict();
        span.end({ outcome: 'inbox-paused' });
        return 'inbox-paused';
      }
    } catch (cause) {
      releaseConflict();
      span.end({ outcome: 'inbox-accept-failed' });
      throw cause;
    }
    let turnId!: string;
    let runtime!: TurnRuntimeState;
    try {
      // Recheck after every pre-owner await has finished. No await may separate
      // this check from registration: Fleet either sees this owner or seals first.
      // Returning before ownership leaves pending input/history and Inbox intact.
      if (this.machineIdentityRestoreSealed) {
        span.end({ outcome: 'identity-restore-pending' });
        return 'identity-restore-pending';
      }
      turnId = this.deps.beginConversationTurn(sessionId, assistantEntryParentTurnId, {
        ...(options.dispatchSource ? { dispatchSource: options.dispatchSource } : {}),
        sessionDoc,
        deferACPUpdateTarget: true,
      });
      const registered = this.registerTurnRuntime({ ...options, turnId });
      if (!registered) {
        const activeTurnId = this.turnControl.get(sessionId)?.turnId ?? turnId;
        this.deps.clearConversationTurn(sessionId, turnId);
        span.end({ outcome: 'duplicate', activeTurnId });
        return 'duplicate';
      }
      runtime = registered;
    } finally {
      releaseConflict();
    }
    let inboxBatch = options.inboxBatch;
    let releaseRetryFailed = false;
    try {
      if (inboxInput) {
        try {
          runtime.inboxOwner = await inbox!.openExecution(inboxInput, turnId, inboxBatch);
        } catch (cause) {
          if (!(cause instanceof InboxExecutionRejected)) throw cause;
          const prior = inbox!.activeExecution(this.deps.workspaceId, sessionId);
          if (!prior || this.liveInboxExecutionIds.has(prior.executionId)) throw cause;
          // Only retry retirement and admission once; never replay the old input.
          releaseRetryFailed = true;
          try {
            await inbox!.release({ ...prior, kind: 'task', config: {}, outcome: 'failed' });
            runtime.inboxOwner = await inbox!.openExecution(inboxInput, turnId, inboxBatch);
            releaseRetryFailed = false;
          } catch (retryCause) {
            this.deps.logger.warn(
              `[${sessionId}] Inbox release/admission retry failed: ${formatErrorMessage(retryCause)}`
            );
            throw cause;
          }
        }
        this.liveInboxExecutionIds.add(runtime.inboxOwner.id);
        inboxBatch = runtime.inboxOwner.batch;
        if (inboxBatch) this.trackInboxNotificationWork(sessionId, runtime, inboxBatch);
      }
    } catch (cause) {
      // Both pre-prompt exits below settle the user input without running it,
      // so the entry a crashed run left open has no owner: close it with them.
      const closeLeftoverEntry = () =>
        this.closeDeadAssistantTurn(sessionId, { turnId, requireSettledUserTurn: true }).catch(
          (closeCause: unknown) =>
            this.deps.logger.warn(
              `[${sessionId}] Failed to close leftover turn ${turnId}: ${formatErrorMessage(closeCause)}`
            )
        );
      try {
        // A rejected begin acquired nothing. Its deterministic ID can match an
        // older blocked execution, which only the recovery owner may release.
        if (inboxInput && !(cause instanceof InboxExecutionRejected))
          await inbox!.release({ ...inboxInput, executionId: turnId, outcome: 'failed' });
      } catch (releaseCause) {
        runtime.releaseFailure = new AggregateError(
          [cause, releaseCause],
          'Inbox preparation and release failed'
        );
      } finally {
        // Preparation acquired no prompt; a failed release write cannot retain its slot.
        this.freeTurnSlot(runtime);
      }
      if (
        !runtime.releaseFailure &&
        userTurnId &&
        inboxInput &&
        !options.inboxBatch &&
        inbox!.inputEnded(this.deps.workspaceId, sessionId, inboxInput.inputId)
      ) {
        // A duplicate can pass dispatch selection before the first execution
        // releases. Its rejection is not evidence of an interrupted prompt.
        if (this.pendingTurnInputIds(sessionId)?.has(userTurnId)) {
          this.repairReleasedTurn(sessionId, sessionDoc);
          span.end({ outcome: 'inbox-input-ended' });
          return 'inbox-input-ended';
        }
        if (
          userTurnId === inboxInput.inputId &&
          (await this.repairCompletedRustInput(
            sessionId,
            sessionDoc,
            userTurnId,
            inboxInput.userId
          ))
        ) {
          span.end({ outcome: 'inbox-input-ended' });
          return 'inbox-input-ended';
        }
        // A process end interrupted this input: settle it like Stop and continue once.
        const continued = await this.continueInterruptedTurn(
          sessionId,
          sessionDoc,
          userTurnId
        ).catch((continueCause: unknown) => {
          this.deps.logger.warn(
            `[${sessionId}] Cannot continue interrupted input ${userTurnId}: ${formatErrorMessage(continueCause)}`
          );
          return false;
        });
        if (continued) {
          await closeLeftoverEntry();
          span.end({ outcome: 'inbox-input-interrupted' });
          return 'inbox-input-ended';
        }
        // An ended input is never admitted again (no replay), so leaving its user
        // turn pending would make dispatch select it ahead of every later message.
        await this.retireEndedInboxInputTurn(sessionId, sessionDoc, userTurnId).catch(
          (retireCause: unknown) =>
            this.deps.logger.warn(
              `[${sessionId}] Failed to retire ended Inbox input ${userTurnId}: ${formatErrorMessage(retireCause)}`
            )
        );
        await closeLeftoverEntry();
        span.end({ outcome: 'inbox-input-ended' });
        return 'inbox-input-ended';
      }
      if (releaseRetryFailed) {
        await this.recordKnownChatFailure({
          sessionId,
          sessionDoc,
          userTurnId,
          reason: 'turn_pre_prompt_failed',
          message:
            "Lody couldn't record the previous turn in its local database (the disk may be full). Free up space and send again.",
        });
        await inbox!
          .abandonInput(this.deps.workspaceId, sessionId, inboxInput!.inputId, true)
          .catch((error: unknown) =>
            this.deps.logger.warn(
              `[${sessionId}] Failed to retire rejected input: ${formatErrorMessage(error)}`
            )
          );
        await closeLeftoverEntry();
      }
      span.end({ outcome: 'inbox-prepare-failed' });
      throw cause;
    }
    const self = this;
    let assistantEntryOpened = false;
    let executionPermit: RealtimeStartPermit | undefined;
    let effectiveErrorContext: VisibleSessionTurnUnhandledErrorContext = {
      code: options.unhandledErrorCode,
      describe: options.describeUnhandledError,
      ...(options.onUnhandledError ? { onUnhandledError: options.onUnhandledError } : {}),
    };

    const program = Effect.scoped(
      Effect.acquireRelease(
        Effect.flatMap(Scope.Scope, (scope) => Scope.fork(scope)),
        (presenceScope, exit) =>
          Effect.gen(function* () {
            const turnRuntime = runtime;
            const wasInterrupted = Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause);
            const wasCancelled = turnRuntime.cancelRequested || wasInterrupted;
            if (turnRuntime.initializationStalled) {
              yield* self.finalizeStalledInitializationEffect(turnRuntime);
            } else if (wasCancelled) {
              yield* self.finalizeCancelledTurnEffect({
                sessionId,
                sessionDoc,
                turnId: turnRuntime.turnId,
                userTurnId: turnRuntime.userTurnId,
                session: turnRuntime.session,
                pendingSession: turnRuntime.pendingSession,
                terminateSession: turnRuntime.terminateSessionOnCancel,
                reportTurnError: self.shouldReportCancelledTurnError(turnRuntime),
              });
            }
            if (turnRuntime.disconnectedTransport && turnRuntime.session) {
              yield* self
                .tryPromise(() =>
                  withTimeout(
                    turnRuntime.session!.terminate(true),
                    TURN_BUDGETS.agentCleanupMs,
                    'Disconnected execution release timed out'
                  )
                )
                .pipe(
                  Effect.catchCause((cause) =>
                    Effect.sync(() => {
                      turnRuntime.releaseFailure = cause;
                    }).pipe(Effect.andThen(Effect.failCause(cause)))
                  ),
                  Effect.orDie
                );
            }
            // Runs on every turn exit (normal, error, Stop/cancel, stall) before
            // `releaseTurnRuntime` frees the slot, unless a completed turn still has active
            // native background work (in which case `releaseVisibleTurn` retires after it ends).
            const quarantinedReason = turnRuntime.session
              ? self.quarantinedSessions.get(turnRuntime.session)
              : undefined;
            const deferQuarantinedForNativeWork =
              Boolean(quarantinedReason) &&
              turnRuntime.finalizeCompleted &&
              !wasCancelled &&
              !turnRuntime.initializationStalled &&
              !turnRuntime.disconnectedTransport &&
              !turnRuntime.releaseFailure &&
              Boolean(turnRuntime.session && self.hasAnyNativeWork(turnRuntime.session));
            if (
              quarantinedReason &&
              !deferQuarantinedForNativeWork &&
              turnRuntime.session &&
              !turnRuntime.disconnectedTransport &&
              self.deps.sessionManager.getSession(sessionId) === turnRuntime.session
            ) {
              yield* self
                .tryPromise(() =>
                  self.retireQuarantinedSession(
                    sessionId,
                    turnRuntime.session!,
                    quarantinedReason,
                    turnRuntime
                  )
                )
                .pipe(Effect.orDie);
            }
            const yielded = self.ownBookkeeping(sessionId, turnRuntime.yieldedFinalization);
            yield* self.ignoreWithWarning(
              sessionId,
              'Yielded bookkeeping continues after release',
              self.tryPromise(() =>
                withTimeout(
                  waitForSteer(yielded, self.shutdownAbort.signal),
                  TURN_BUDGETS.bookkeepingMs,
                  'Yielded finalization timed out'
                )
              )
            );
            // Raw work drains before presence clears; failed cleanup retains the Inbox owner.
            yield* Scope.close(presenceScope, exit).pipe(
              Effect.catchCause((cause) =>
                Effect.sync(() => {
                  turnRuntime.releaseFailure = cause;
                }).pipe(Effect.andThen(Effect.failCause(cause)))
              )
            );
            if (!turnRuntime.releaseFailure && !inboxInput) self.releaseTurnRuntime(turnRuntime);
          })
      ).pipe(
        Effect.flatMap((presenceScope) =>
          Effect.gen(function* () {
            if (
              yield* self.tryPromise(() =>
                isSessionCollaborationStopped(self.deps.workspaceDocument.repo, sessionId)
              )
            ) {
              yield* runtime.handle.stopAnyTurn({
                _tag: 'InternalAbort',
                pendingInput: 'preserve',
              });
              return undefined;
            }
            const presenceLease = yield* Scope.provide(
              self.acquireSessionActivePresence(sessionId, 'initializing'),
              presenceScope
            );

            const setUnhandledErrorContext = (
              context: VisibleSessionTurnUnhandledErrorContext
            ): void => {
              effectiveErrorContext = context;
            };

            let branchObservedSession: ISession | undefined;
            const bindSession = (nextSession: ISession): void => {
              if (branchObservedSession !== nextSession) {
                branchObservedSession = nextSession;
                // Presentation metadata never gates the first agent prompt.
                void self.deps.syncSessionBranchName(sessionId, nextSession);
              }
              runtime.session = nextSession;
              runtime.pendingSession = undefined;
              runtime.startStage = undefined;
            };

            const trackPendingSession = Effect.fnUntraced(function* (
              pendingSession: Promise<ISession> | (() => Promise<ISession>),
              pendingOptions?: { terminateOnCancel?: boolean }
            ): Effect.fn.Return<ISession, unknown, never> {
              const pending = yield* Effect.try({
                try: () =>
                  typeof pendingSession === 'function' ? pendingSession() : pendingSession,
                catch: (error) => error,
              });
              void self.clientLossRawWork.track(pending);
              runtime.pendingSession = pending;
              if (pendingOptions?.terminateOnCancel) {
                runtime.terminateSessionOnCancel = true;
              }
              return yield* self.tryPromise(() =>
                traceAsync(
                  self.deps.logger,
                  'execution.wait_pending_session',
                  { sessionId, turnId: runtime.turnId },
                  async () => await pending
                )
              );
            });

            const abortIfCancelled = Effect.fnUntraced(function* (cancelOptions?: {
              terminateSession?: boolean;
            }): Effect.fn.Return<void, unknown, never> {
              if (cancelOptions?.terminateSession) {
                runtime.terminateSessionOnCancel = true;
              }
              const userTurnWasCancelled =
                !runtime.cancelRequested &&
                !runtime.settlement?.decision &&
                (yield* self.tryPromise(() =>
                  self.isUserTurnCancelled(sessionDoc, runtime.userTurnId)
                ));
              if (!runtime.cancelRequested && !userTurnWasCancelled) {
                // A completed create/restore fence must not override a later
                // keep cancellation after a replacement has been prepared.
                if (cancelOptions?.terminateSession) {
                  runtime.terminateSessionOnCancel = false;
                }
                return undefined;
              }
              yield* self.finalizeCancelledTurnEffect({
                sessionId,
                sessionDoc,
                turnId: runtime.turnId,
                userTurnId: runtime.userTurnId,
                session: runtime.session,
                pendingSession: runtime.pendingSession,
                terminateSession:
                  cancelOptions?.terminateSession ?? runtime.terminateSessionOnCancel,
                reportTurnError: self.shouldReportCancelledTurnError(runtime),
              });
              yield* Effect.fail(new SessionTurnCancelled({ sessionId, turnId: runtime.turnId }));
              return undefined;
            });

            const openAssistantEntry = Effect.fnUntraced(function* (openOptions?: {
              analytics?: VisibleSessionTurnAnalytics;
              unhandledErrorContext?: VisibleSessionTurnUnhandledErrorContext;
            }): Effect.fn.Return<void, unknown, never> {
              if (openOptions?.unhandledErrorContext) {
                effectiveErrorContext = openOptions.unhandledErrorContext;
              }
              const wasOpened = assistantEntryOpened;
              if (!wasOpened && assistantEntryParentTurnId === runtime.userTurnId)
                yield* self.tryPromise(() => self.bindTurnHistory(runtime));
              yield* self.tryPromise(() =>
                traceAsync(
                  self.deps.logger,
                  'execution.open_assistant_entry',
                  {
                    sessionId,
                    turnId: runtime.turnId,
                    ...(userTurnId ? { userTurnId } : {}),
                    alreadyOpened: wasOpened,
                  },
                  async () =>
                    await self.deps.createAssistantEntryForTurn(
                      sessionId,
                      sessionDoc,
                      runtime.turnId,
                      runtime.session?.agentClient?.currentModel,
                      assistantEntryParentTurnId
                    )
                )
              );
              if (wasOpened) {
                return undefined;
              }
              assistantEntryOpened = true;

              const analytics = openOptions?.analytics;
              if (analytics) {
                self.recordTurnStarted(sessionId, runtime.turnId, {
                  dispatchMode: analytics.dispatchMode,
                  hasReplayPrompt: false,
                });
              }

              if (userTurnId) {
                yield* self.tryPromise(() =>
                  traceAsync(
                    self.deps.logger,
                    'execution.set_dispatch_processing',
                    { sessionId, turnId: runtime.turnId, userTurnId },
                    async () => await self.setDispatchProcessing(sessionId, sessionDoc, userTurnId)
                  )
                );
              }
              return undefined;
            });

            const prompt = Effect.fnUntraced(function* (
              promptBlocks: ContentBlock[]
            ): Effect.fn.Return<void, unknown, never> {
              const activeSession = runtime.session;
              const agentClient = activeSession?.agentClient;
              const acpSessionId = activeSession?.acpSessionId;
              if (!agentClient || !acpSessionId) {
                yield* Effect.fail(new Error('Agent session was not ready'));
                return undefined;
              }
              if (
                yield* self.tryPromise(() =>
                  isSessionCollaborationStopped(self.deps.workspaceDocument.repo, sessionId)
                )
              ) {
                yield* runtime.handle.stopAnyTurn({
                  _tag: 'InternalAbort',
                  pendingInput: 'preserve',
                });
              }
              yield* abortIfCancelled();
              const origin = runtime.invocation?.inputConfig._lodyAutomation;
              if (origin?.maintenance && origin.nativeSessionId === acpSessionId) {
                const remaining = origin.maintenance.expiresAt - Date.now();
                if (
                  remaining > 0 &&
                  agentClient.getAvailableCommandsForSession(acpSessionId) === undefined
                ) {
                  yield* self.tryPromise((signal) =>
                    agentClient.waitForAvailableCommands(
                      Math.min(remaining, ACP_MAINTENANCE_COMMANDS_WAIT_MS),
                      signal
                    )
                  );
                  yield* abortIfCancelled();
                }
              }
              if (!runtime.promptStarted && options.onTurnStarted) {
                const started = yield* self.tryPromise(options.onTurnStarted).pipe(
                  Effect.mapError(
                    (cause) =>
                      new SessionTurnStartFenceFailed({
                        sessionId,
                        turnId: runtime.turnId,
                        cause,
                      })
                  ),
                  // Finalize while this runtime still owns the session; settlement is not success.
                  Effect.tapError(() =>
                    self.ignoreWithWarning(
                      sessionId,
                      'Failed to finalize a rejected input start fence',
                      self.tryPromise(() => self.handleTurnError(sessionId, sessionDoc))
                    )
                  )
                );
                if (!started) {
                  yield* Effect.fail(
                    new SessionTurnClaimContended({
                      sessionId,
                      turnId: runtime.turnId,
                    })
                  );
                  return undefined;
                }
              }

              if (inboxBatch && !runtime.promptStarted) {
                const batch = inboxBatch;
                const members = yield* self.tryPromise(() => runtime.inboxOwner!.members());
                const historyMembers = batchHistoryMembers(batch, members);
                const batchTurnId =
                  batch.kind === 'automatic' ? batch.inputId : `operation-batch:${batch.batchId}`;
                const batchBeforeTurnId = runtime.turnId;
                const batchTimestamp = new Date(getServerNow()).toISOString();
                const gateWait = self.deps.awaitTurnHistoryGate?.(sessionId);
                const batchHistoryAbort =
                  options.dispatchSource === 'rpc' ? new AbortController() : undefined;
                if (batchHistoryAbort) runtime.inboxBatchHistoryAbort = batchHistoryAbort;
                const projectBatchTurn = async (): Promise<void> => {
                  if (gateWait) {
                    if (batchHistoryAbort) {
                      try {
                        await waitForSteer(gateWait, batchHistoryAbort.signal);
                      } catch (cause) {
                        if (batchHistoryAbort.signal.aborted) return;
                        throw cause;
                      }
                    } else {
                      await gateWait;
                    }
                  }
                  if (batchHistoryAbort?.signal.aborted) return;
                  const backend = await createSessionBackend(sessionDoc);
                  if (batchHistoryAbort?.signal.aborted) return;
                  for (const member of historyMembers) {
                    if (batchHistoryAbort?.signal.aborted) return;
                    const progressId = `operation-progress:${batch.sessionId}:${member.operationId}`;
                    try {
                      const progress = await backend.readTurn(progressId);
                      if (progress.state === 'ready') {
                        const completion = member.completion;
                        const items =
                          completion.type === 'result'
                            ? completion.value.items
                            : completion.type === 'cancelled'
                              ? (completion.partial?.items ?? [])
                              : [];
                        const linked = findProgressMessageId([progress.turn], {
                          requesterSessionId: batch.sessionId as SessionId,
                          operationId: member.operationId,
                          kind: member.operationKind,
                          items,
                          completion,
                        });
                        if (linked) member.progressMessageId = linked;
                      }
                    } catch (cause) {
                      self.deps.logger.warn(
                        `[${sessionId}] Failed to link operation progress ${progressId} for batch ${batch.batchId}: ${formatErrorMessage(cause)}`
                      );
                    }
                  }
                  if (batchHistoryAbort?.signal.aborted) return;
                  if (batchHistoryAbort) {
                    const [assistantAnchor, userAnchor] = await Promise.all([
                      backend.readTurn(batchBeforeTurnId),
                      userTurnId ? backend.readTurn(userTurnId) : Promise.resolve(undefined),
                    ]);
                    if (
                      batchHistoryAbort.signal.aborted ||
                      assistantAnchor.state !== 'ready' ||
                      (userAnchor !== undefined && userAnchor.state !== 'ready')
                    ) {
                      batchHistoryAbort.abort();
                      return;
                    }
                  }
                  const batchThreadRoots = mergeThreadRootsScalar(
                    undefined,
                    members.map((member) => member.originThreadId)
                  );
                  await backend.applyHistoryAction({
                    kind: 'upsert-turn',
                    beforeTurnId: batchBeforeTurnId,
                    turn: {
                      id: batchTurnId,
                      role: 'system',
                      author: { v: 1, kind: 'system' },
                      userId: batch.userId,
                      timestamp: batchTimestamp,
                      ...(batchThreadRoots ? { threadRoots: batchThreadRoots } : {}),
                      finished: true,
                      fileDiff: [],
                      items: [
                        {
                          type: 'operation_completion_batch',
                          batchId: batch.batchId,
                          memberCount: batch.memberCount,
                          members: historyMembers,
                          deliveryStatus: 'prepared',
                        },
                      ],
                    },
                  });
                };
                promptBlocks = [
                  ...promptBlocks,
                  { type: 'text', text: batchPreview(batch, members) },
                ];
                if (batchHistoryAbort) {
                  const write = projectBatchTurn().catch((cause: unknown) => {
                    if (batchHistoryAbort.signal.aborted) return;
                    self.deps.logger.warn(
                      `[${sessionId}] Inbox history batch projection failed: ${formatErrorMessage(cause)}`
                    );
                  });
                  runtime.inboxBatchHistory = write;
                  void self.ownBookkeeping(sessionId, write);
                } else {
                  yield* self.tryPromise(projectBatchTurn);
                }
              }
              runtime.inboxOwner?.register(sessionExecutionResource(activeSession));
              runtime.terminateSessionOnCancel = false;
              self.deps.activateConversationTurnForACPUpdates(sessionId, runtime.turnId);

              yield* Effect.acquireUseRelease(
                runtime.handle.setPhase('prompting').pipe(Effect.as(activeSession)),
                () =>
                  self
                    .tryPromise((signal) =>
                      traceAsync(
                        self.deps.logger,
                        'execution.agent_prompt',
                        {
                          sessionId,
                          turnId: runtime.turnId,
                          acpSessionId,
                          promptBlocks: promptBlocks.length,
                        },
                        async () => {
                          const worktreeOrigin = runtime.invocation?.inputConfig._lodyAutomation;
                          if (worktreeOrigin?.expectedHeads?.length)
                            await verifyAutomationWorktreeHeads(
                              worktreeOrigin,
                              await sessionDoc.getMetaState(),
                              activeSession
                            );
                          const start = () => {
                            const currentInvocation = runtime.invocation;
                            const origin = currentInvocation?.inputConfig._lodyAutomation;
                            if (
                              origin &&
                              currentInvocation &&
                              !self.automationSubmissionGuard?.(
                                sessionId,
                                currentInvocation.sourceTurnId,
                                origin,
                                activeSession.getProviderBinding?.() ?? null
                              )
                            )
                              throw new Error('AUTOMATION_ADMISSION_CHANGED');
                            if (origin?.nativeSessionId && acpSessionId !== origin.nativeSessionId)
                              throw new Error('AUTOMATION_NATIVE_SESSION_CHANGED');
                            if (origin?.maintenance) {
                              if (origin.maintenance.expiresAt <= Date.now())
                                throw new Error('AUTOMATION_MAINTENANCE_EXPIRED');
                              if (
                                activeSession.agentClient !== agentClient ||
                                activeSession.acpSessionId !== acpSessionId ||
                                !supportsNativeCompact(
                                  agentClient.getAvailableCommandsForSession(acpSessionId)
                                )
                              )
                                throw new Error('AUTOMATION_NATIVE_COMPACT_UNAVAILABLE');
                            }
                            if (runtime.settlement)
                              self.operationInbox!.bindTurn(runtime.settlement.binding, true);
                            runtime.promptStarted = true;
                            runtime.submissionOutcome = undefined;
                            const raw = agentClient.prompt(acpSessionId, promptBlocks, {
                              signal,
                              ...(runtime.goalControl ? { goalControl: runtime.goalControl } : {}),
                              ...(agentClient.getProtocolVersion?.() === 2
                                ? {
                                    onSubmissionOutcome: (outcome) => {
                                      runtime.submissionOutcome = outcome;
                                    },
                                  }
                                : {}),
                            });
                            if (daemonLossObserver.enabled) {
                              const rawAcp = agentClient.pendingPromptCompletion;
                              if (rawAcp) void self.clientLossRawWork.track(rawAcp);
                            }
                            runtime.rawPromptCompletion = raw.then(
                              () => undefined,
                              (cause) => {
                                const classified = classifyTurnSubmissionFailure(
                                  cause,
                                  runtime.submissionOutcome
                                );
                                if (classified.outcome && !runtime.submissionOutcome) {
                                  runtime.submissionOutcome = classified.outcome;
                                }
                                runtime.disconnectedTransport = classified.disconnectedTransport;
                              }
                            );
                            void self.clientLossRawWork.track(runtime.rawPromptCompletion);
                            runtime.inboxOwner?.track(runtime.rawPromptCompletion!);
                            return raw;
                          };
                          const submitted = inboxInput
                            ? await runtime.inboxOwner!.submit(start)
                            : { value: start() };
                          const initialRun = self.createPromptHandoffRun({
                            turnId: runtime.turnId,
                            promptPromise: submitted.value,
                          });
                          if (inboxBatch) {
                            const batch = inboxBatch;
                            const batchHistorySignal = runtime.inboxBatchHistoryAbort?.signal;
                            const markSubmitted = async (): Promise<void> => {
                              if (batchHistorySignal?.aborted) return;
                              await (
                                await createSessionBackend(sessionDoc)
                              ).applyHistoryAction({
                                kind: 'operation-batch-status',
                                batchId: batch.batchId,
                                turnId:
                                  batch.kind === 'automatic'
                                    ? batch.inputId
                                    : `operation-batch:${batch.batchId}`,
                                status: 'submitted',
                              });
                            };
                            if (runtime.inboxBatchHistory) {
                              const next = runtime.inboxBatchHistory
                                .then(markSubmitted)
                                .catch((cause: unknown) =>
                                  self.deps.logger.warn(
                                    `Inbox history status projection failed: ${formatErrorMessage(cause)}`
                                  )
                                );
                              runtime.inboxBatchHistory = next;
                              void self.ownBookkeeping(sessionId, next);
                            } else {
                              await markSubmitted().catch((cause) =>
                                self.deps.logger.warn(
                                  `Inbox history status projection failed: ${formatErrorMessage(cause)}`
                                )
                              );
                            }
                          }
                          await self.awaitPromptHandoffTail(runtime, initialRun);
                        }
                      )
                    )
                    .pipe(
                      Effect.catch((error) =>
                        Effect.sync(() => {
                          runtime.promptFailed = true;
                        }).pipe(Effect.flatMap(() => Effect.fail(error)))
                      )
                    ),
                () =>
                  Effect.gen(function* () {
                    if (runtime.handle.phase === 'prompting') {
                      yield* runtime.handle.setPhase('preparing');
                    }
                    // A fiber interrupt bypasses the prompt's serialized tail.
                    // Join only the local adoption already in progress before
                    // cleanup captures the user and reply to finish.
                    if (runtime.publishingHandoff) yield* Deferred.await(runtime.publishingHandoff);
                    runtime.activePromptRun = undefined;
                  })
              );
              self.deps.clearActiveTurnId(sessionId, runtime.turnId);
              return undefined;
            });

            const claimExecution = Effect.fnUntraced(function* (
              scope: () => Promise<readonly LocalProjectId[]>
            ): Effect.fn.Return<readonly LocalProjectId[] | undefined, unknown> {
              const gate = self.deps.encryptedExecution;
              if (!gate && !self.deps.encryptedWorkspace) return undefined;
              yield* abortIfCancelled();
              const continuation =
                !userTurnId && runtime.inboxOwner?.batch ? runtime.inboxOwner : undefined;
              const authorized =
                gate && (userTurnId || continuation) ? yield* self.tryPromise(scope) : [];
              const result =
                gate && userTurnId
                  ? yield* gate.claim({
                      workspaceId: self.deps.workspaceId,
                      sessionId,
                      userTurnId,
                      localProjectIds: [...authorized],
                      requesterUserId: options.invocation?.requesterUserId,
                      inputConfig: options.invocation?.inputConfig,
                    })
                  : gate && continuation
                    ? yield* self.claimInboxContinuation(gate, continuation, {
                        sessionId,
                        localProjectIds: authorized,
                      })
                    : { state: 'denied' as const };
              if (continuation) {
                inboxBatch = continuation.batch;
                if (inboxBatch && runtime.inboxNotificationWork)
                  self.trackInboxNotificationWork(sessionId, runtime, inboxBatch);
              }
              if (result.state === 'pending-evidence') {
                runtime.withdrawInboxExecution = true;
                return yield* Effect.fail(new SessionTurnExecutionDeferred());
              }
              if (result.state === 'claimed') {
                executionPermit = result.permit;
                runtime.encryptedPrincipal = result.principal;
                runtime.encryptedOrigin = result.origin
                  ? {
                      requesterDevice: result.origin.requesterDevice,
                      localProjectIds: [...authorized],
                    }
                  : undefined;
                runtime.encryptedDerivations = new Set();
                // Authorization may have yielded while Stop was requested.
                yield* abortIfCancelled();
                self.deps.logger.debug('[e2ee-rpc-timing]', {
                  stage: 'handler-start',
                  userTurnId,
                  at: yield* Clock.currentTimeMillis,
                });
                return authorized;
              }
              if (result.state === 'uncertain' && userTurnId) {
                yield* self.tryPromise(() =>
                  self.settleUncertainEncryptedTurn(sessionId, sessionDoc, userTurnId)
                );
                return yield* Effect.fail(
                  new SessionTurnClaimContended({ sessionId, turnId: runtime.turnId })
                );
              }
              if (result.state === 'completed' && userTurnId) {
                const backend = yield* self.tryPromise(() =>
                  self.getSessionBackend(sessionDoc, sessionId)
                );
                const read = yield* self.tryPromise(() => backend.readTurn(userTurnId));
                if (read.state === 'ready' && isTerminalInputStatus(read.turn.status)) {
                  return yield* Effect.fail(
                    new SessionTurnClaimContended({ sessionId, turnId: runtime.turnId })
                  );
                }
              }
              return yield* self.recordKnownChatFailureAndHaltEffect({
                sessionId,
                sessionDoc,
                userTurnId,
                reason: 'turn_pre_prompt_failed',
                message:
                  result.state === 'completed' || (continuation && result.state === 'uncertain')
                    ? 'This encrypted turn already finished and will not be started again.'
                    : result.state === 'denied' && result.reason
                      ? encryptedRefusalMessage(result.reason)
                      : 'This encrypted turn is not authorized for execution.',
              });
            });

            // Bound the whole turn against the initialization stall watchdog.
            // The watchdog only ever fires while the published presence status
            // is `initializing`, so a turn that reaches `running` races against
            // an effect that never completes and pays nothing.
            yield* Effect.raceFirst(
              body({
                turnId: runtime.turnId,
                runtime,
                setUnhandledErrorContext,
                bindSession,
                trackPendingSession,
                abortIfCancelled,
                openAssistantEntry,
                prompt,
                claimExecution,
              }),
              self.awaitInitializationStall(sessionId, sessionDoc, runtime, presenceLease)
            );
            if (executionPermit && self.deps.encryptedExecution) {
              // Execution never repeats to repair a failed result write. The
              // retained start remains uncertain and the actual turn can release.
              yield* self.ignoreWithWarning(
                sessionId,
                'Encrypted execution result remains unknown',
                self.deps.encryptedExecution.complete(executionPermit)
              );
            }
            return undefined;
          })
        )
      )
    );

    const fiber = Effect.runFork(program);
    runtime.fiber = fiber;
    // Failure bookkeeping is best effort and must never skip the release below.
    // When it throws too (for example a status write on a document that stopped
    // accepting writes), skipping the release would leave this registration in
    // place: every later input for the session is then refused as
    // `active-session`, and no recovery path owns the leaked slot.
    let failureHandlingError: unknown;
    try {
      await this.awaitTurnFiber(fiber, sessionId, turnId);
      if (outcome === 'unknown') {
        outcome = 'completed';
      }
    } catch (error) {
      try {
        outcome = await this.settleVisibleTurnFailure({
          sessionId,
          sessionDoc,
          runtime,
          error,
          errorContext: effectiveErrorContext,
        });
      } catch (handlingError) {
        failureHandlingError = handlingError;
        outcome = 'failure-handling-failed';
        this.deps.logger.error(
          `[${sessionId}] Failed to finalize failed turn ${runtime.turnId}; releasing it anyway (original error: ${formatErrorMessage(error)}): ${formatErrorMessage(handlingError)}`,
          handlingError
        );
      }
    } finally {
      if (!runtime.promptStarted) {
        runtime.inboxBatchHistoryAbort?.abort();
        this.deps.clearConversationTurn(sessionId, runtime.turnId);
      }
      span.end({ outcome, turnId });
    }
    await this.releaseVisibleTurn({
      sessionId,
      sessionDoc,
      runtime,
      inbox,
      inboxInput,
      inboxBatch,
      outcome,
    });
    if (failureHandlingError !== undefined) throw failureHandlingError;
    return outcome;
  }

  /** Classify a visible turn's failure and publish its user-visible result. */
  private async settleVisibleTurnFailure(options: {
    sessionId: SessionId;
    sessionDoc: SessionDocument;
    runtime: TurnRuntimeState;
    error: unknown;
    errorContext: VisibleSessionTurnUnhandledErrorContext;
  }): Promise<string> {
    const { sessionId, sessionDoc, runtime, error, errorContext } = options;
    // The provider has already returned and the exact pair has a durable
    // verdict. A failure writing that verdict must not invent a failed chat.
    if (runtime.settlement?.decision?.status === 'handled') {
      runtime.notificationOutcome = { kind: 'succeeded' };
      this.deps.logger.warn(
        `[${sessionId}] Completed turn ${runtime.turnId} needs finalization: ${formatErrorMessage(error)}`
      );
      return 'completed';
    }
    if (error instanceof SessionTurnExecutionDeferred) return 'execution-deferred';
    if (isSessionTurnClaimContended(error)) {
      return 'claim-contended';
    }
    if (isSessionTurnStartFenceFailed(error)) {
      this.deps.logger.warn(
        `[${sessionId}] Input start fence failed before provider execution: ${formatErrorMessage(error.cause)}`
      );
      return 'start-fence-failed';
    }
    if (isSessionTurnHalted(error)) {
      runtime.notificationOutcome = { kind: 'failed', code: error.reason };
      await this.finalizeHaltedTurn({
        sessionId,
        sessionDoc,
        turnId: runtime.turnId,
        reason: error.reason,
      });
      return `halted-${error.reason}`;
    }
    if (
      isSessionTurnCancelled(error) ||
      runtime.cancelFinalized ||
      runtime.cancelRequested ||
      (!runtime.settlement && (await this.isUserTurnCancelled(sessionDoc, runtime.userTurnId)))
    ) {
      const explicitlyCancelled =
        runtime.cancelRequested ||
        runtime.settlement?.decision?.status === 'canceled' ||
        (!runtime.settlement && (await this.isUserTurnCancelled(sessionDoc, runtime.userTurnId)));
      runtime.notificationOutcome = explicitlyCancelled
        ? { kind: 'cancelled' }
        : { kind: 'unknown', code: 'execution_interrupted' };
      return 'cancelled';
    }
    const parsedError = parseACPError(error);
    const submissionClassification = classifyTurnSubmissionFailure(
      error,
      runtime.submissionOutcome
    );
    if (submissionClassification.outcome && !runtime.submissionOutcome) {
      runtime.submissionOutcome = submissionClassification.outcome;
    }
    runtime.capacityFailure = classifyCapacityFailure(error);
    runtime.notificationOutcome = submissionClassification.isAuthRequired
      ? { kind: 'failed', code: 'acp_auth_required' }
      : submissionClassification.isAmbiguousTransport
        ? { kind: 'unknown', code: 'agent_disconnected' }
        : {
            kind: 'failed',
            code: parsedError ? mapACPErrorToFailureReason(parsedError) : errorContext.code,
          };
    // An explicit transport verdict cannot establish whether the prompt
    // reached the provider. Preserve it through late Stop and history repair.
    this.decideTurnHistory(
      runtime,
      runtime.promptStarted && submissionClassification.outcome?.status === 'transport_ambiguous'
        ? 'delivery_unknown'
        : 'failed'
    );
    await this.handleVisibleTurnUnhandledError({
      sessionId,
      sessionDoc,
      userTurnId: runtime.userTurnId,
      runtime,
      error,
      code: errorContext.code,
      describe: errorContext.describe,
      onUnhandledError: errorContext.onUnhandledError,
    });
    return 'unhandled-error-recorded';
  }

  /**
   * Hand the turn's Inbox execution back and drop its registration.
   *
   * Releasing a turn returns its ownership slot: in-flight ACP requests have
   * ended and the Inbox execution record is written. It does NOT terminate the
   * agent process, which stays alive for the next turn to reuse; only idle GC
   * (`LODY_SESSION_GC_IDLE_TIMEOUT_MS`, 20 minutes by default), memory-pressure
   * eviction, archive, or an abnormal path (an agent that ignores Stop, a lost
   * connection) ends it.
   *
   * An unconfirmed release retires the old Session and returns the slot. Cleanup
   * gets one bounded background attempt with the old handles, never the successor.
   */
  private async releaseVisibleTurn(options: {
    sessionId: SessionId;
    sessionDoc: SessionDocument;
    runtime: TurnRuntimeState;
    inbox: OperationInboxLegacy | undefined;
    inboxInput: InboxInput | undefined;
    inboxBatch: InboxBatch | undefined;
    outcome: string;
  }): Promise<void> {
    const { sessionId, sessionDoc, runtime, inbox, inboxInput, inboxBatch, outcome } = options;
    const invocation = runtime.invocation;
    const client = runtime.session?.agentClient;
    let compactInputConfig = invocation?.compactInputConfig;
    if (compactInputConfig && client && runtime.session?.acpSessionId) {
      const live = getAcpRuntimeConfigPatchFromOptions(
        runtime.session.acpSessionId,
        client.getConfigOptions?.() ?? []
      );
      compactInputConfig = {
        ...compactInputConfig,
        ...(client.currentModel?.modelId ? { modelId: client.currentModel.modelId } : {}),
        ...(live.modeId ? { modeId: live.modeId } : {}),
        configOptionValues: {
          ...compactInputConfig.configOptionValues,
          ...live.configOptionValues,
        },
      };
    }
    let compactBoundaryMeta:
      | Pick<
          SessionMeta,
          'cliType' | 'agentType' | 'agentConfigId' | 'latestUserMsgId' | 'lastHandledUserMsgId'
        >
      | undefined;
    if (invocation?.requesterUserId && this.automationObservations) {
      try {
        compactBoundaryMeta = await sessionDoc.getMetaState();
      } catch (cause) {
        this.deps.logger.warn('Automation compact boundary could not be captured', cause);
      }
    }
    const observation: SessionAutomationObservation | undefined =
      invocation?.requesterUserId && this.automationObservations
        ? {
            sessionId,
            turnId: invocation.sourceTurnId,
            assistantTurnId: runtime.turnId,
            userId: invocation.requesterUserId,
            nativeSessionId: runtime.session?.acpSessionId ?? undefined,
            binding: runtime.session?.getProviderBinding?.(),
            modelId: client?.currentModel?.modelId,
            outcome: runtime.cancelRequested
              ? 'cancelled'
              : runtime.releaseFailure
                ? 'unknown'
                : outcome === 'completed' && !runtime.promptFailed
                  ? 'completed'
                  : 'failed',
            capacityFailure: runtime.capacityFailure,
            inputConfig: invocation.inputConfig,
            ...(compactInputConfig ? { compactInputConfig } : {}),
            ...(compactBoundaryMeta && compactInputConfig !== null
              ? {
                  compactRuntime: {
                    cliType: compactBoundaryMeta.cliType,
                    agentType: compactBoundaryMeta.agentType,
                    ...(compactBoundaryMeta.agentConfigId
                      ? { agentConfigId: compactBoundaryMeta.agentConfigId }
                      : {}),
                  },
                  inputPointers: {
                    latestUserMsgId: compactBoundaryMeta.latestUserMsgId ?? null,
                    lastHandledUserMsgId: compactBoundaryMeta.lastHandledUserMsgId ?? null,
                  },
                }
              : {}),
            released: false,
            finalized: runtime.finalizeCompleted || runtime.failureFinalized === true,
            observedAt: Date.now(),
            ...client?.getAutomationObservations(),
          }
        : undefined;
    if (observation) {
      try {
        this.automationObservations?.stage(observation);
      } catch (cause) {
        this.deps.logger.warn('Automation turn observation could not be staged', cause);
      }
    }
    let inputWithdrawn = false;
    try {
      const withdrawn = Boolean(
        inboxInput &&
        runtime.withdrawInboxExecution &&
        !runtime.promptStarted &&
        !runtime.cancelRequested &&
        !runtime.releaseFailure &&
        (await runtime.inboxOwner!.withdraw().catch((cause: unknown) => {
          this.deps.logger.warn(
            `[${sessionId}] Inbox withdraw failed; releasing instead: ${formatErrorMessage(cause)}`
          );
          return false;
        }))
      );
      inputWithdrawn = withdrawn;
      if (inboxInput && !withdrawn) {
        await runtime.inboxOwner!.finish(
          runtime.cancelRequested || outcome === 'cancelled'
            ? 'user_stop'
            : outcome === 'completed' && !runtime.promptFailed && runtime.promptStarted
              ? 'normal'
              : 'failed',
          runtime.releaseFailure
        );
        if (inboxBatch) {
          const pendingBatchHistory = runtime.inboxBatchHistory;
          const batchHistorySignal = runtime.inboxBatchHistoryAbort?.signal;
          runtime.afterRelease.push(() =>
            this.runBookkeepingStage(sessionId, 'operation-batch-status', async () => {
              await pendingBatchHistory;
              if (batchHistorySignal?.aborted) return;
              await (
                await createSessionBackend(sessionDoc)
              ).applyHistoryAction({
                kind: 'operation-batch-status',
                batchId: inboxBatch.batchId,
                turnId:
                  inboxBatch.kind === 'automatic'
                    ? inboxBatch.inputId
                    : `operation-batch:${inboxBatch.batchId}`,
                status: resolveOperationBatchDeliveryStatus({
                  promptStarted: runtime.promptStarted,
                  promptFailed: runtime.promptFailed,
                  outcome,
                  submissionOutcome: runtime.submissionOutcome,
                }),
              });
            })
          );
        }
        if (runtime.inboxOwner!.failure) runtime.releaseFailure = runtime.inboxOwner!.failure;
      }
      if (runtime.inboxBatchHistory) {
        await withTimeout(
          waitForSteer(runtime.inboxBatchHistory, this.shutdownAbort.signal),
          TURN_BUDGETS.bookkeepingMs,
          'Inbox batch history projection timed out'
        ).catch((cause: unknown) => {
          runtime.inboxBatchHistoryAbort?.abort();
          this.deps.logger.warn(
            `[${sessionId}] Inbox batch history projection did not finish before release; skipping late write: ${formatErrorMessage(cause)}`
          );
        });
      }
    } catch (cause) {
      runtime.inboxBatchHistoryAbort?.abort();
      runtime.releaseFailure ??= cause;
      this.deps.logger.warn(
        `[${sessionId}] Inbox release incomplete: ${formatErrorMessage(cause)}`
      );
    } finally {
      // Freeze the outcome before waking a successor; delivery owns no prompt slot.
      const fact = this.resolveTurnOutcomeFact(runtime, !!inboxInput);
      const alertUser = (fact?.audience ?? this.effectiveTurnAudience(runtime)).kind !== 'agent';
      const watchdogReplyId =
        this.isWatchdogOnlyTurn(runtime) &&
        runtime.notificationOutcome?.kind === 'succeeded' &&
        !runtime.cancelRequested
          ? runtime.turnId
          : undefined;
      const completedAt = getServerNow();
      // Register before freeTurnSlot so an MCP `settle` arriving during `await inbox.wake()`
      // never falls into a gap between `turnControl` and `pendingCompletionSettles`.
      const completion = runtime.finalizeCompleted && !runtime.releaseFailure;
      const pendingSettle = { settleOnCompletion: runtime.handle.settleOnCompletion };
      const clearPendingSettle = () => {
        if (this.pendingCompletionSettles.get(sessionId) === pendingSettle) {
          this.pendingCompletionSettles.delete(sessionId);
        }
      };
      if (completion) {
        this.pendingCompletionSettles.set(sessionId, pendingSettle);
      }
      try {
        if (runtime.releaseFailure) {
          if (runtime.session) this.deps.sessionManager.detachSession(runtime.session);
          else if (runtime.pendingSession)
            this.deps.sessionManager.abandonPendingSessionCreate(sessionId, 'unconfirmed-release');
          this.reportSessionStopFailure(
            sessionId,
            runtime.turnId,
            'terminate',
            new Error(
              'Some processes from the previous turn could not be confirmed stopped; continuing.'
            ),
            runtime
          );
          void this.requestReleaseRecovery(sessionId, runtime);
        }
        if (inboxInput || runtime.releaseFailure) {
          this.freeTurnSlot(runtime);
          // A dispatch check may still be waiting on an unrelated projection.
          // Verify/repair the pair independently, after releasing the live slot.
          if (runtime.settlement && !runtime.releaseFailure) {
            this.repairReleasedTurn(sessionId, sessionDoc);
          }
          if (inbox && outcome !== 'execution-deferred') {
            await inbox!
              .wake()
              .catch((cause: unknown) =>
                this.deps.logger.warn(
                  `[${sessionId}] Inbox wake failed: ${formatErrorMessage(cause)}`
                )
              );
            this.onInboxReleased?.(sessionId);
          }
        }
      } finally {
        if (observation && this.automationObservations) {
          const delivery = this.automationObservations
            .turn({
              ...observation,
              released: !!inboxInput && !runtime.releaseFailure,
              outcome: runtime.releaseFailure ? 'unknown' : observation.outcome,
            })
            .catch((cause) =>
              this.deps.logger.warn('Automation turn observation could not be persisted', cause)
            );
          this.ownedWork.add(delivery);
          void delivery.finally(() => this.ownedWork.delete(delivery));
        }
        for (const run of runtime.afterRelease.splice(0))
          void this.ownBookkeeping(sessionId, Promise.resolve().then(run));
        const syncTurnExitLiveActivityFallback = () => {
          const requesterUserId = runtime.invocation?.requesterUserId;
          if (!requesterUserId) return;
          this.scheduleLiveActivitySummarySync(requesterUserId, {
            sessionId,
            triggerReason: runtime.cancelRequested
              ? 'turn_cancelled'
              : completion
                ? 'prompt_completed'
                : 'turn_ended',
            status: 'idle',
          });
        };
        const notify = async () => {
          if (fact) await this.publishTurnOutcomeFact(fact);
          else syncTurnExitLiveActivityFallback();
        };
        const own = (work: Promise<unknown>) => {
          const owned = Promise.allSettled([work]);
          this.ownedWork.add(owned);
          void owned.then(() => {
            this.ownedWork.delete(owned);
            daemonLossObserver.changed();
          });
        };
        // Failure attention is independent of successful delivery. Never delay it on sync.
        const publishCompletion = (settlement: 'settled' | 'interrupted', at: number) => {
          void this.wakeDelegatedRequesterCloudMachine(sessionId, sessionDoc, runtime);
          return publishTurnCompletionLegacy({
            signal: this.completionPublicationAbort.signal,
            completedAt: at,
            alertUser,
            quietWhen:
              watchdogReplyId && settlement === 'settled'
                ? {
                    turnId: watchdogReplyId,
                    matches: isQuietBotWatchdogReply,
                    onQuiet: syncTurnExitLiveActivityFallback,
                  }
                : undefined,
            shouldSettleOnCompletion: () =>
              runtime.handle.settleOnCompletion || pendingSettle.settleOnCompletion,
            sessionDoc,
            workspaceDocument: this.deps.workspaceDocument,
            notify: async () => {
              if (fact && fact.outcome.kind !== 'succeeded') return;
              if (fact && settlement === 'interrupted') {
                return this.publishTurnOutcomeFact({
                  ...fact,
                  outcome: { kind: 'unknown', code: 'native_work_interrupted' },
                });
              }
              return notify();
            },
          })
            .catch((error: unknown) => {
              this.deps.logger.warn(
                `[${sessionId}] Turn completion publication incomplete (turnId=${runtime.turnId}): ${formatErrorMessage(error)}`
              );
            })
            .finally(clearPendingSettle);
        };
        const retireDeferredQuarantinedSession = () => {
          const session = runtime.session;
          if (!session) return;
          const quarantinedReason = this.quarantinedSessions.get(session);
          if (!quarantinedReason || this.deps.sessionManager.getSession(sessionId) !== session) {
            return;
          }
          this.scheduleQuarantinedRetirementWhenIdle(sessionId, session, quarantinedReason, own);
        };
        // Agent work that outlived the Turn keeps it unfinished for its reader. The wait
        // holds no write, so only the publication after it is owned bookkeeping.
        const nativeWork = completion ? this.watchNativeWork(sessionId, runtime.turnId) : undefined;
        if (nativeWork) {
          let withdrawn = false;
          const unregisterWithdraw = this.registerNativeWorkWithdraw(
            sessionId,
            runtime.turnId,
            () => {
              withdrawn = true;
              clearPendingSettle();
            }
          );
          void awaitNativeWorkSettlementLegacy(nativeWork, this.completionPublicationAbort.signal)
            .then((settlement) => {
              if (
                settlement === 'superseded' ||
                withdrawn ||
                this.completionPublicationAbort.signal.aborted
              ) {
                unregisterWithdraw();
                clearPendingSettle();
                return;
              }
              own(
                (async () => {
                  try {
                    if (settlement === 'interrupted')
                      await this.recordNativeWorkInterrupted(sessionId, runtime.turnId);
                    if (withdrawn || this.completionPublicationAbort.signal.aborted) return;
                    unregisterWithdraw();
                    await publishCompletion(settlement, Math.max(completedAt, getServerNow()));
                  } finally {
                    unregisterWithdraw();
                    clearPendingSettle();
                    retireDeferredQuarantinedSession();
                  }
                })()
              );
            })
            .catch(() => {
              // Shutdown withdrew the wait; nothing was published or written.
              unregisterWithdraw();
              clearPendingSettle();
            });
        } else if (completion) {
          own(publishCompletion('settled', completedAt));
          retireDeferredQuarantinedSession();
        }
        if (
          !completion &&
          outcome !== 'execution-deferred' &&
          !inputWithdrawn &&
          !this.completionPublicationAbort.signal.aborted
        ) {
          void this.wakeDelegatedRequesterCloudMachine(sessionId, sessionDoc, runtime);
        }
        if ((fact && fact.outcome.kind !== 'succeeded') || (!fact && !completion)) {
          own(notify());
        }
      }
    }
  }

  private async wakeDelegatedRequesterCloudMachine(
    sessionId: SessionId,
    sessionDoc: SessionDocument,
    runtime: TurnRuntimeState
  ): Promise<void> {
    try {
      const ensureAwake = this.deps.ensureCloudMachineAwake;
      if (!ensureAwake) return;
      const invocation = runtime.invocation;
      if (
        invocation?.standaloneCreate === true ||
        isStandaloneCreateInputConfig(invocation?.inputConfig)
      ) {
        return;
      }
      let requesterSessionId: SessionId | undefined;
      if (invocation?.notificationAudience?.kind === 'agent') {
        requesterSessionId = invocation.notificationAudience.sessionId;
      } else if (invocation?.notificationAudience?.kind === 'user') {
        return;
      } else if (invocation?.sourceTurnId) {
        const backend = await createSessionBackend(sessionDoc);
        const input = await backend.history.readTurn(invocation.sourceTurnId);
        if (
          input.state !== 'ready' ||
          input.turn.role !== 'user' ||
          isStandaloneCreateInputConfig(input.turn.inputConfig)
        ) {
          return;
        }
        const author = readMessageAuthor(input.turn.author);
        if (author?.kind !== 'agent' || !author.sessionId) return;
        requesterSessionId = author.sessionId as SessionId;
      } else {
        return;
      }
      const getDocMeta = this.deps.workspaceDocument?.repo?.getDocMeta?.bind(
        this.deps.workspaceDocument.repo
      );
      if (!getDocMeta) return;
      const requesterSessionRecord = await getDocMeta(getSessionRoomId(requesterSessionId));
      if (!requesterSessionRecord?.meta || isLoroRepoDocDeleted(requesterSessionRecord)) return;
      const requesterSessionMeta = requesterSessionRecord.meta as SessionMeta;
      if (
        !requesterSessionMeta.machineId ||
        requesterSessionMeta.machineId === this.deps.machineId
      ) {
        return;
      }
      const targetMachineRecord = await getDocMeta(
        getMachineRoomId(requesterSessionMeta.machineId)
      );
      if (!targetMachineRecord?.meta || isLoroRepoDocDeleted(targetMachineRecord)) return;
      if (getMachineHostType(targetMachineRecord.meta as MachineMeta) !== 'cloud') return;
      const presenceView =
        typeof this.deps.workspaceDocument.getMachinePresenceView === 'function'
          ? await this.deps.workspaceDocument.getMachinePresenceView().catch(() => undefined)
          : undefined;
      const callerObservedOffline = Boolean(
        presenceView &&
        !presenceView.online.has(requesterSessionMeta.machineId) &&
        presenceView.synced
      );
      await ensureAwake({
        workspaceId: this.deps.workspaceId,
        machineId: requesterSessionMeta.machineId,
        ...(invocation?.requesterUserId ? { requesterUserId: invocation.requesterUserId } : {}),
        callerObservedOffline,
      });
    } catch (error) {
      this.deps.logger.warn(
        `[${sessionId}] Failed to wake delegated requester Cloud Machine: ${formatErrorMessage(error)}`
      );
    }
  }

  /**
   * The agent reported work after its Turn and its process ended first: the conversation
   * records it, and the reader is alerted to an unknown result rather than a success.
   */
  private recordNativeWorkInterrupted(sessionId: SessionId, turnId: string): Promise<void> {
    return (this.deps.recordNativeWorkInterrupted?.(sessionId, turnId) ?? Promise.resolve()).catch(
      (cause: unknown) =>
        this.deps.logger.warn(
          `[${sessionId}] Failed to record interrupted background work: ${formatErrorMessage(cause)}`
        )
    );
  }

  private recordTurnCancelledByAgent(sessionId: SessionId, turnId: string): Promise<void> {
    return (this.deps.recordTurnCancelledByAgent?.(sessionId, turnId) ?? Promise.resolve()).catch(
      (cause: unknown) =>
        this.deps.logger.warn(
          `[${sessionId}] Failed to record agent-cancelled turn warning: ${formatErrorMessage(cause)}`
        )
    );
  }

  /** Re-stamp `settledAt` at turn completion so an in-turn (or post-release) settle stays settled. */
  markTurnSettleOnCompletion(sessionId: SessionId): void {
    const handle = this.turnControl.get(sessionId);
    if (handle && Effect.runSync(handle.markSettleOnCompletion())) {
      return;
    }
    const pending = this.pendingCompletionSettles.get(sessionId);
    if (pending) {
      pending.settleOnCompletion = true;
    }
  }

  /** True when the active turn (if any) should alert the human unread watermark on activity writes. */
  shouldAlertUserForActiveTurn(sessionId: SessionId): boolean {
    const runtime = this.turnControl.get(sessionId)?.data;
    if (!runtime) return true;
    // Explicit Bot bubbles mark their own unread. Defer other upload activity to settlement.
    return (
      !this.isWatchdogOnlyTurn(runtime) && this.effectiveTurnAudience(runtime).kind !== 'agent'
    );
  }

  private isWatchdogOnlyTurn(runtime: TurnRuntimeState): boolean {
    const invocation = runtime.invocation;
    return (
      invocation?.botWatchdog === true &&
      !runtime.inboxOwner?.batch &&
      !invocation.standaloneCreate &&
      !isStandaloneCreateInputConfig(invocation.inputConfig)
    );
  }

  /** Freeze causal sender provenance once the exact input is available; never changes authorization. */
  setTurnNotificationAudience(
    sessionId: SessionId,
    sourceTurnId: string,
    audience: TurnResultAudience,
    options?: { standaloneCreate?: boolean }
  ): void {
    const invocation = this.turnControl.get(sessionId)?.data.invocation;
    if (invocation?.sourceTurnId !== sourceTurnId) return;
    if (options?.standaloneCreate === true) {
      invocation.standaloneCreate = true;
    }
    if (!invocation.notificationAudience || invocation.notificationAudience.kind === 'unknown') {
      invocation.notificationAudience = { ...audience };
    }
  }

  private effectiveTurnAudience(runtime: TurnRuntimeState): TurnResultAudience {
    return resolveEffectiveTurnAudience({
      senderAudience: runtime.invocation?.notificationAudience,
      inputConfig: runtime.invocation?.inputConfig,
      standaloneCreate: runtime.invocation?.standaloneCreate,
      notificationOrigins: this.notificationOrigins(runtime),
    });
  }

  private notificationOrigins(runtime: TurnRuntimeState): string[] {
    const invocation = runtime.invocation;
    const isHumanOriginated =
      invocation?.notificationAudience?.kind === 'user' ||
      invocation?.standaloneCreate === true ||
      isStandaloneCreateInputConfig(invocation?.inputConfig);
    return [
      ...new Set([
        ...(isHumanOriginated && invocation ? [invocation.sourceTurnId] : []),
        ...(runtime.inboxNotificationWork?.userId === invocation?.requesterUserId
          ? (runtime.inboxNotificationWork?.originTurnIds ?? [])
          : []),
      ]),
    ];
  }

  private resolveTurnOutcomeFact(
    runtime: TurnRuntimeState,
    hasInbox: boolean
  ): TurnOutcomeFact | undefined {
    const invocation = runtime.invocation;
    if (
      !this.deps.turnFinalization.onTurnOutcome ||
      !runtime.notificationOutcome ||
      !invocation?.requesterUserId
    )
      return undefined;
    // Stop can arrive while history/Inbox settlement is awaiting I/O.
    if (
      runtime.cancelRequested &&
      !runtime.initializationStalled &&
      (!runtime.settlement?.decision || runtime.settlement.decision.status === 'canceled')
    )
      runtime.notificationOutcome = { kind: 'cancelled' };
    else if (runtime.releaseFailure && runtime.notificationOutcome.kind !== 'cancelled')
      runtime.notificationOutcome = { kind: 'unknown', code: 'execution_release_failed' };
    const scope = {
      workspaceId: this.deps.workspaceId,
      sessionId: runtime.sessionId,
      userId: invocation.requesterUserId,
    };
    const origins = this.notificationOrigins(runtime);
    let completedOrigins = origins;
    // Failures need attention now. Success requires at least one original
    // human request to have no pending Operations or unconsumed results.
    if (runtime.notificationOutcome.kind === 'succeeded' && origins.length) {
      try {
        const pending = this.notificationWork?.pendingOrigins(scope, origins);
        if (pending) completedOrigins = origins.filter((origin) => !pending.has(origin));
        if ((hasInbox && !pending) || (pending && origins.every((origin) => pending.has(origin))))
          return undefined;
      } catch (error) {
        this.deps.logger.warn(
          `[${runtime.sessionId}] Cannot establish notification completion: ${formatErrorMessage(error)}`
        );
        return undefined;
      }
    }
    return {
      scope: { workspaceId: scope.workspaceId, recipientId: scope.userId },
      sessionId: runtime.sessionId,
      turnId: invocation.sourceTurnId,
      assistantTurnId: runtime.turnId,
      audience: this.effectiveTurnAudience(runtime),
      outcome: { ...runtime.notificationOutcome },
      originTurnIds: completedOrigins,
    };
  }

  private async publishTurnOutcomeFact(fact: TurnOutcomeFact): Promise<void> {
    // Execution ownership is already released; a slow channel cannot hold the
    // Session's prompt slot or Inbox launch. The host drain owns this delivery.
    try {
      await this.deps.turnFinalization.onTurnOutcome?.(fact);
    } catch (error) {
      this.deps.logger.error(
        `[${fact.sessionId}] Turn notification submission failed: ${formatErrorMessage(error)}`
      );
    }
  }

  private async upsertSessionMeta(
    sessionId: SessionId,
    patch: Partial<SessionMeta>
  ): Promise<void> {
    const upsertDocMeta = this.deps.workspaceDocument.repo.upsertDocMeta?.bind(
      this.deps.workspaceDocument.repo
    );
    if (!upsertDocMeta) {
      return;
    }
    await upsertDocMeta(getSessionRoomId(sessionId), patch);
  }

  /** Per-session record of terminal turn statuses whose history entry was absent at write time. */
  private readonly terminalTurnStatusWithoutEntry = new Map<
    SessionId,
    Map<string, InboxTurnDecision['status']>
  >();
  private static readonly TERMINAL_TURN_RECORD_LIMIT = 16;

  recordTerminalUserTurnStatusWithoutEntry(
    sessionId: SessionId,
    userTurnId: string,
    status: InboxTurnDecision['status']
  ): void {
    let records = this.terminalTurnStatusWithoutEntry.get(sessionId);
    if (!records) {
      records = new Map();
      this.terminalTurnStatusWithoutEntry.set(sessionId, records);
    }
    records.delete(userTurnId);
    records.set(userTurnId, status);
    while (records.size > SessionExecutionService.TERMINAL_TURN_RECORD_LIMIT) {
      const oldest = records.keys().next().value;
      if (oldest === undefined) break;
      records.delete(oldest);
    }
  }

  private async bindTurnHistory(runtime: TurnRuntimeState, submitted = false) {
    const inbox = this.operationInbox,
      owner = runtime.inboxOwner,
      inputId = runtime.userTurnId;
    if (!inbox || !owner || !inputId || owner.input?.inputId !== inputId) return;
    const backend = await createSessionBackend(runtime.sessionDoc);
    if (!backend.turnSettlement) return;
    const binding = {
      sessionId: runtime.sessionId,
      executionId: owner.id,
      inputId,
      assistantId: runtime.turnId,
      generation: backend.turnSettlement.generation,
    };
    inbox.bindTurn(binding, submitted);
    runtime.settlement = { port: backend.turnSettlement, binding };
  }

  private decideTurnHistory(runtime: TurnRuntimeState, status: InboxTurnDecision['status']) {
    const settlement = runtime.settlement;
    if (!settlement || !this.operationInbox) return;
    try {
      settlement.decision ??= this.operationInbox.decideTurn({
        ...settlement.binding,
        status,
        endedAt: getServerNow(),
      });
    } catch (error) {
      // Control storage failure cannot prevent direct writes or release.
      this.deps.logger.error(
        `[${runtime.sessionId}] Failed to persist turn outcome: ${formatErrorMessage(error)}`
      );
    }
    return settlement.decision;
  }

  pendingTurnInputIds(sessionId: SessionId): ReadonlySet<string> | undefined {
    const decisions = this.operationInbox?.pendingTurns(sessionId);
    return decisions?.length ? new Set(decisions.map((decision) => decision.inputId)) : undefined;
  }

  hasPendingTurnHistory(sessionId: SessionId): boolean {
    try {
      return (this.operationInbox?.pendingTurns(sessionId).length ?? 0) > 0;
    } catch {
      // Keep the watch active. The owned repair reports and retries a failed read.
      return true;
    }
  }

  private readonly historyRepairs = new InFlightDedupe<SessionId, TurnHistoryProgress>();

  private repairReleasedTurn(sessionId: SessionId, doc: SessionDocument): void {
    if (this.shutdownAbort.signal.aborted) return;
    void this.ownBookkeeping(
      sessionId,
      this.repairTurnHistory(sessionId, doc).finally(() => this.onInboxReleased?.(sessionId))
    );
  }

  /** Release, Stop and the watcher share one attempt. Only a matching claim
   * can be retired under the rewrite lease. Producers own latestUserMsgId. */
  repairTurnHistory(sessionId: SessionId, doc: SessionDocument): Promise<TurnHistoryProgress> {
    return this.historyRepairs.run(sessionId, () => this.settlePendingHistory(sessionId, doc));
  }

  private async settlePendingHistory(
    sessionId: SessionId,
    doc: SessionDocument
  ): Promise<TurnHistoryProgress> {
    const inbox = this.operationInbox;
    if (!inbox || this.liveTurnId(sessionId) != null) return 'unchanged';
    const pending = inbox.pendingTurns(sessionId);
    if (!pending.length) return 'unchanged';
    const release = this.tryAcquireSessionRewriteConflictLease(sessionId);
    if (!release) return 'retry';
    try {
      return await this.applyTurnDecisions(sessionId, doc, inbox, pending);
    } finally {
      release();
    }
  }

  private async writeDispatchRetirement(
    sessionId: SessionId,
    patch: Partial<SessionMeta> | undefined
  ) {
    if (!patch) return;
    // Only retirement of the actual processing owner can make the
    // session idle. A late result correction has no such authority.
    await this.upsertSessionMeta(
      sessionId,
      'processingUserMsgId' in patch ? { ...patch, status: SessionStatusFactory.idle() } : patch
    );
  }

  /** The caller holds the rewrite lease, including recovery of a pre-binding Stop. */
  private async applyTurnDecisions(
    sessionId: SessionId,
    doc: SessionDocument,
    inbox: OperationInboxLegacy,
    pending: readonly InboxTurnDecision[]
  ): Promise<TurnHistoryProgress> {
    let changed = false;
    const { turnSettlement } = await createSessionBackend(doc);
    if (!turnSettlement || this.operationInbox !== inbox) return 'unchanged';
    const before = await doc.getMetaState();
    let firstFailure: { cause: unknown } | undefined;
    let projectionPending = false;
    const observed = new Map<string, ObservedTurn>();
    const unresolved = new Set<string>();
    for (const decision of pending) {
      if (this.operationInbox !== inbox) return 'unchanged';
      try {
        const applied = appliedSteer(before, decision.inputId);
        const result = await turnSettlement.repair({
          ...decision,
          ...(applied ? { deliveredSteer: true } : {}),
          cancellationReason:
            decision.status === 'canceled'
              ? this.getInboxInputCancellationReason(sessionId, decision.inputId)
              : undefined,
        });
        const input = typeof result === 'string' ? result : result.input;
        const status = observeTerminalInput(this, sessionId, decision, input);
        if (result === 'pending') unresolved.add(decision.executionId);
        observed.set(decision.inputId, { decision, result, status });
      } catch (cause) {
        this.recordTerminalUserTurnStatusWithoutEntry(sessionId, decision.inputId, decision.status);
        unresolved.add(decision.executionId);
        firstFailure ??= { cause };
      }
    }

    // A handoff may have committed before its metadata write. Derive one
    // retirement from all the verified pairs, then check the persisted
    // projection before deleting any of that execution's evidence.
    const meta = await doc.getMetaState();
    if (!meta || this.operationInbox !== inbox) return 'retry';
    const current = meta.processingUserMsgId && observed.get(meta.processingUserMsgId);
    const patch =
      current && unresolved.has(current.decision.executionId)
        ? undefined
        : pendingDispatchPatch(meta, observed);
    if (patch) {
      await this.writeDispatchRetirement(sessionId, patch);
      const saved = await doc.getMetaState();
      if (!saved || pendingDispatchPatch(saved, observed)) return 'retry';
      changed = true;
    }
    for (const { decision, result, status } of observed.values()) {
      if (this.operationInbox !== inbox) break;
      if (unresolved.has(decision.executionId)) continue;
      const input = typeof result === 'string' ? result : result.input;
      if (input === 'pending' || input === 'missing-input') continue;
      try {
        const operationId = getSteerOperationId(decision.inputId);
        const steer = appliedSteer(meta, decision.inputId);
        // Retire stale projections before acknowledging a superseded binding.
        // Only a verified input can publish a verdict, including a retained one.
        if (steer && this.operationInbox === inbox) {
          const settled =
            status && (steer.phase !== 'settled' || steer.status !== status)
              ? { ...steer, phase: 'settled' as const, status, updatedAt: Date.now() }
              : undefined;
          if (settled || meta.steerTurnStatuses?.[decision.inputId]) {
            await this.updateSteerTurnStatus(sessionId, decision.inputId, undefined, {
              sessionDoc: doc,
              operation: settled,
            });
            const saved = await doc.getMetaState();
            const record = saved?.steerOperationLedger?.[operationId];
            if (
              !saved ||
              saved.steerTurnStatuses?.[decision.inputId] ||
              (status &&
                record &&
                (record.status !== status ||
                  record.phase !== 'settled' ||
                  record.delivery !== 'applied'))
            ) {
              projectionPending = true;
              continue;
            }
          }
        }
        if (typeof result === 'object' && !result.replyPresent) continue;
        if (
          input === 'settled' &&
          (decision.status === 'failed' || decision.status === 'delivery_unknown')
        ) {
          const uncertain = decision.status === 'delivery_unknown';
          try {
            await turnSettlement.ensureFailureNotice(
              decision,
              buildChatFailureNotice(
                uncertain ? 'agent_disconnected' : 'acp_unknown_error',
                uncertain
                  ? 'The connection ended before the agent confirmed delivery.'
                  : 'Turn execution failed.',
                undefined,
                undefined,
                decision
              )
            );
          } catch (cause) {
            // The pair and its processing claim have settled. Retain the
            // receipt for retry without fencing the next independent input.
            this.deps.logger.warn(
              `[${sessionId}] Failure notice deferred: ${formatErrorMessage(cause)}`
            );
            projectionPending = true;
            continue;
          }
        }
        inbox.acknowledgeTurn(decision);
        changed = true;
      } catch (error) {
        firstFailure ??= { cause: error };
      }
    }
    if (firstFailure) throw firstFailure.cause;
    if (projectionPending) return 'retry';
    return changed ? 'repaired' : 'unchanged';
  }

  private async setTerminalUserTurnStatus(
    sessionId: SessionId,
    sessionDoc: SessionDocument,
    userTurnId: string,
    status: InboxTurnDecision['status']
  ) {
    const runtime = this.turnControl.get(sessionId)?.data;
    const binding = runtime?.settlement?.binding;
    const bound =
      binding?.inputId === userTurnId && runtime?.inboxOwner?.input?.inputId === userTurnId;
    if (bound && runtime) status = this.decideTurnHistory(runtime, status)?.status ?? status;
    const meta = await this.getSessionMeta(sessionId);
    const authority = dispatchAuthority(
      meta,
      runtime?.userTurnId === userTurnId && !!runtime.promptStarted
    );
    const backend = await createSessionBackend(sessionDoc, meta);
    const steered = meta?.steerTurnStatuses?.[userTurnId] === 'processing';
    // Only the unbound compatibility path needs a separate late-entry
    // projection. Bound inputs, including yielded ones, share the writer's
    // verdict and their Inbox decision owns the ledger until repair.
    const owned = binding?.inputId === userTurnId;
    if (steered && !backend.turnSettlement) {
      await this.setSteerHistoryStatus(sessionId, sessionDoc, userTurnId, status);
      const current = await backend.readTurn(userTurnId);
      if (
        current.state === 'ready' &&
        current.turn.role === 'user' &&
        isTerminalInputStatus(current.turn.status)
      )
        status = current.turn.status;
      return { status, authority, bound: false };
    }
    const cancellationReason =
      status === 'canceled'
        ? (this.getInboxInputCancellationReason(sessionId, userTurnId) ??
          machineTurnInterruptionReason())
        : undefined;
    const effective = await settleSessionInput(
      this,
      backend,
      sessionId,
      {
        inputId: userTurnId,
        status,
        cancellationReason,
        ...(appliedSteer(meta, userTurnId) ? { deliveredSteer: true } : {}),
      },
      owned ? binding.generation : undefined
    );
    if (steered && !owned && effective)
      await this.setSteerHistoryStatus(sessionId, sessionDoc, userTurnId, effective);
    return effective && { status: effective, authority, bound };
  }

  /** Terminal status recorded for a turn whose entry had not synced when it finished. */
  getTerminalUserTurnStatusWithoutEntry(
    sessionId: SessionId,
    userTurnId: string
  ): InboxTurnDecision['status'] | undefined {
    return this.terminalTurnStatusWithoutEntry.get(sessionId)?.get(userTurnId);
  }

  /** Forget a terminal-without-entry record after the watcher repaired the late entry. */
  clearTerminalUserTurnStatusWithoutEntry(sessionId: SessionId, userTurnId: string): void {
    const records = this.terminalTurnStatusWithoutEntry.get(sessionId);
    records?.delete(userTurnId);
    if (records && records.size === 0) {
      this.terminalTurnStatusWithoutEntry.delete(sessionId);
    }
  }

  /** The `userTurnId` owned by the session's active turn runtime, if any. */
  getActiveUserTurnId(sessionId: SessionId): string | undefined {
    return this.turnControl.get(sessionId)?.data.userTurnId;
  }

  /**
   * Encrypted only: the verified principal of the active turn driving `sourceTurnId`.
   * After write authorization, reserve one slot per request; identical retries reuse it. Past the
   * bound, new requests fail closed; accepted IDs can retry within the same turn.
   */
  reserveEncryptedDerivation(
    sessionId: SessionId,
    sourceTurnId: string,
    requestId: string
  ): { kind: 'owner' } | { kind: 'member' } | undefined {
    const runtime = this.readInvokingRuntime(sessionId);
    if (!runtime || runtime.cancelRequested || runtime.invocation?.sourceTurnId !== sourceTurnId)
      return undefined;
    if (runtime.encryptedPrincipal === 'owner') return { kind: 'owner' };
    if (
      (runtime.encryptedPrincipal !== 'member' && runtime.encryptedPrincipal !== 'derived') ||
      !runtime.encryptedOrigin
    )
      return undefined;
    if (!requestId) return undefined;
    const used = (runtime.encryptedDerivations ??= new Set<string>());
    if (!used.has(requestId) && used.size >= MAX_DERIVED_TURNS_PER_ORIGIN) return undefined;
    used.add(requestId);
    return { kind: 'member' };
  }

  /** Encrypted agent control acts as the turn's verified principal and its projects. */
  getEncryptedControlPrincipal(
    sessionId: SessionId
  ):
    | { kind: 'owner' }
    | { kind: 'member'; requesterDevice: string; localProjectIds: readonly string[] }
    | undefined {
    const runtime = this.readInvokingRuntime(sessionId);
    if (!runtime || runtime.cancelRequested) return undefined;
    if (runtime.encryptedPrincipal === 'owner') return { kind: 'owner' };
    if (
      (runtime.encryptedPrincipal === 'member' || runtime.encryptedPrincipal === 'derived') &&
      runtime.encryptedOrigin
    )
      return { kind: 'member', ...runtime.encryptedOrigin };
    return undefined;
  }

  capturePluginToolTurn(sessionId: SessionId) {
    // Released ACP processes may still serve ordinary Session tools, never this turn's lease.
    const runtime = this.readInvokingRuntime(sessionId);
    const principal = this.getActiveInvocationContext(sessionId);
    if (
      !runtime ||
      !principal ||
      principal.sender?.kind !== 'user' ||
      ((this.deps.encryptedExecution || this.deps.encryptedWorkspace) &&
        runtime.encryptedPrincipal !== 'owner' &&
        runtime.encryptedPrincipal !== 'member')
    )
      return;
    const invocation = runtime.invocation;
    const turnId = runtime.turnId;
    return {
      turnId,
      sourceTurnId: principal.sourceTurnId,
      userId: principal.requesterUserId,
      isCurrent: () =>
        runtime.turnId === turnId &&
        this.readInvokingRuntime(sessionId) === runtime &&
        runtime.invocation === invocation &&
        this.getActiveInvocationContext(sessionId)?.sourceTurnId === principal.sourceTurnId,
    };
  }

  getActiveInvocationContext(sessionId: SessionId):
    | {
        requesterUserId: string;
        sourceTurnId: string;
        inputConfig: SessionTurnInputConfig;
        notificationOriginTurnIds: string[];
        notificationProvenancePending?: boolean;
        sender?: { kind: 'user' } | { kind: 'agent'; sessionId: SessionId };
      }
    | undefined {
    const runtime = this.readInvokingRuntime(sessionId);
    if (
      !runtime ||
      runtime.cancelRequested ||
      runtime.releaseFailure ||
      (runtime.inboxOwner?.input &&
        this.isInboxInputCanceled(sessionId, runtime.inboxOwner?.input.inputId))
    ) {
      return undefined;
    }
    // In encrypted workspaces the history row's userId is unauthenticated display
    // data and never authority. Derived work from an owner turn keeps today's
    // behavior; from a shared member's turn it is re-authorized as that member when
    // written and when it starts. Unclaimed turns expose no invocation identity.
    if (
      (this.deps.encryptedExecution || this.deps.encryptedWorkspace) &&
      runtime.encryptedPrincipal !== 'owner' &&
      runtime.encryptedPrincipal !== 'member' &&
      runtime.encryptedPrincipal !== 'derived'
    ) {
      return undefined;
    }
    const { invocation } = runtime;
    if (!invocation?.requesterUserId) {
      throw new Error(`Active invocation identity is unavailable for session ${sessionId}`);
    }
    return {
      requesterUserId: invocation.requesterUserId,
      sourceTurnId: invocation.sourceTurnId,
      inputConfig: invocation.inputConfig,
      ...(invocation.notificationAudience?.kind === 'user'
        ? { sender: { kind: 'user' as const } }
        : invocation.notificationAudience?.kind === 'agent'
          ? {
              sender: {
                kind: 'agent' as const,
                sessionId: invocation.notificationAudience.sessionId,
              },
            }
          : {}),
      notificationOriginTurnIds: this.notificationOrigins(runtime),
      ...((!invocation.notificationAudience ||
        invocation.notificationAudience.kind === 'unknown') &&
      runtime.inboxOwner?.input?.kind !== 'automatic'
        ? { notificationProvenancePending: true }
        : {}),
    };
  }

  private async setDispatchProcessing(
    sessionId: SessionId,
    sessionDoc: SessionDocument,
    userTurnId: string
  ): Promise<void> {
    const backend = await this.getSessionBackend(sessionDoc, sessionDoc.sessionId);
    await backend.applyHistoryAction({
      kind: 'user-status',
      turnId: userTurnId,
      status: 'processing',
    });
    await this.upsertSessionMeta(sessionId, {
      // Dispatch producers own `latestUserMsgId`. Execution only claims its
      // own processing slot, so an awaited status write can never overwrite a
      // newer activation published by another peer.
      processingUserMsgId: userTurnId,
    });
    await this.acknowledgeSteerTurn(sessionId, userTurnId);
  }

  private async transitionDispatchOwnership(options: {
    sessionId: SessionId;
    sessionDoc: SessionDocument;
    previousUserTurnId?: string;
    nextUserTurnId: string;
  }): Promise<void> {
    const previous = options.previousUserTurnId;
    const outcome =
      previous &&
      (await this.setTerminalUserTurnStatus(
        options.sessionId,
        options.sessionDoc,
        previous,
        'handled'
      ));
    await this.setSteerHistoryStatus(
      options.sessionId,
      options.sessionDoc,
      options.nextUserTurnId,
      'processing',
      'applied'
    );
    const current = await this.getSessionMeta(options.sessionId);
    if (hasOtherDispatchClaim(current, previous)) return;
    const retired =
      previous && outcome
        ? terminalDispatchPatch(current, previous, outcome.status, outcome.authority)
        : undefined;
    await this.upsertSessionMeta(options.sessionId, {
      ...retired,
      processingUserMsgId: options.nextUserTurnId,
    });
  }

  private async clearDispatchProcessing(sessionId: SessionId): Promise<void> {
    await this.upsertSessionMeta(sessionId, {
      processingUserMsgId: undefined,
    });
  }

  private async getSessionHistoryQuery(sessionDoc: SessionDocument) {
    const backend = await this.getSessionBackend(sessionDoc, sessionDoc.sessionId);
    return await backend.readHistoryQuery();
  }

  private async buildHistoryReplay(
    sessionDoc: SessionDocument,
    excludeTurnId?: string,
    options?: ReplayPromptBuilderOptions
  ): Promise<ReplayPromptResult> {
    const backend = await this.getSessionBackend(sessionDoc, sessionDoc.sessionId);
    if (!options && backend.readHistoryReplay) return backend.readHistoryReplay(excludeTurnId);
    const builder = await backend.foldHistory(
      () => createReplayPromptBuilder(options ? { ...options, excludeTurnId } : { excludeTurnId }),
      (state, entry) => state.add(entry)
    );
    return builder.finish();
  }

  /**
   * Create dispatch has no `meta.acpSessionId`, but that does not prove the
   * conversation is empty: a first start can fail during process startup.
   * Replay is best-effort. Wait briefly for earlier turns, but if the mirror or
   * backend cannot provide them, start the requested turn without replay rather
   * than blocking a session that otherwise could run.
   */
  private hasPriorCreateHistory(
    meta: SessionMeta | undefined,
    userTurnId: string | undefined
  ): boolean {
    if (!meta) return false;
    if ((meta.externalHistory?.importedTurnCount ?? 0) > 0) return true;
    return [meta.lastHandledUserMsgId, meta.processingUserMsgId, meta.latestUserMsgId].some(
      (turnId) => !!turnId && turnId !== userTurnId
    );
  }

  private async buildCreateHistoryReplay(args: {
    sessionId: SessionId;
    sessionDoc: SessionDocument;
    userTurnId?: string;
    meta?: SessionMeta;
    replayOptions?: ReplayPromptBuilderOptions;
  }): Promise<ReplayPromptResult | undefined> {
    const { sessionId, sessionDoc, userTurnId, meta, replayOptions } = args;
    if (!userTurnId || !this.hasPriorCreateHistory(meta, userTurnId)) {
      return undefined;
    }

    try {
      const replayHistory = await this.waitForReplayableHistory({
        sessionId,
        sessionDoc,
        excludeTurnId: userTurnId,
      });
      const hasReplayableEntry = replayHistory.some(
        (entry) =>
          !isReplayEntryExcluded(entry, userTurnId) &&
          (entry.role === 'user' || entry.role === 'assistant')
      );
      if (!hasReplayableEntry) {
        this.deps.logger.warn(
          `[${sessionId}] Continuing create without history replay; prior turns were expected but none are replayable`
        );
        return undefined;
      }
      const replay = await this.buildHistoryReplay(sessionDoc, userTurnId, replayOptions);
      if (replay.stats.messagesIncluded === 0) {
        this.deps.logger.warn(
          `[${sessionId}] Continuing create without history replay; replay contained no messages`
        );
        return undefined;
      }
      return replay;
    } catch (error) {
      this.deps.logger.warn(
        `[${sessionId}] Continuing create without history replay: ${formatErrorMessage(error)}`
      );
      return undefined;
    }
  }

  private async getSessionBackend(
    sessionDoc: SessionDocument,
    sessionId: SessionId
  ): Promise<SessionBackend> {
    return await createSessionBackend(sessionDoc, await this.getSessionMeta(sessionId));
  }

  /**
   * Read session history for a replay prompt, waiting briefly while it is empty.
   *
   * `SessionDocument.getHistory` is a local mirror read and never blocks on
   * sync, so right after a daemon restart it can hold only the turn that was
   * just delivered over RPC. A caller about to trade a resumable ACP session
   * for a fresh one needs to tell "this session genuinely has nothing to
   * replay" apart from "history has not arrived on this machine yet", and the
   * dispatch watcher's own wait only covers the pending user turn, not the
   * conversation before it.
   *
   * Bounded and best-effort: with no mirror to subscribe to there is nothing to
   * wait on, so the first read is returned as-is.
   */
  private async waitForReplayableHistory(args: {
    sessionId: SessionId;
    sessionDoc: SessionDocument;
    excludeTurnId?: string;
    stopAtExcludeTurnId?: boolean;
    timeoutMs?: number;
  }): Promise<Awaited<ReturnType<SessionExecutionService['getSessionHistoryQuery']>>> {
    const hasReplayableEntry = (
      history: Awaited<ReturnType<SessionExecutionService['getSessionHistoryQuery']>>
    ): boolean =>
      hasPriorReplayableEntryBefore(history, args.excludeTurnId, args.stopAtExcludeTurnId ?? false);

    let latest = await this.getSessionHistoryQuery(args.sessionDoc);
    if (hasReplayableEntry(latest)) {
      return latest;
    }

    // Control fields and history both count as wakeups; each check re-reads.
    const subscribe = (listener: () => void) => subscribeSessionChanges(args.sessionDoc, listener);

    const timeoutMs = args.timeoutMs ?? REPLAYABLE_HISTORY_SYNC_TIMEOUT_MS;
    const startedAtMs = Date.now();
    return await new Promise<
      Awaited<ReturnType<SessionExecutionService['getSessionHistoryQuery']>>
    >((resolve) => {
      let settled = false;
      let checking = false;
      let recheckRequested = false;
      let unsubscribe: (() => void) | undefined;
      let timer: ReturnType<typeof setTimeout> | null = null;

      const finish = (
        history: Awaited<ReturnType<SessionExecutionService['getSessionHistoryQuery']>>
      ): void => {
        if (settled) {
          return;
        }
        settled = true;
        if (timer) {
          clearTimeout(timer);
        }
        unsubscribe?.();
        resolve(history);
      };

      const check = (): void => {
        if (settled) {
          return;
        }
        if (checking) {
          recheckRequested = true;
          return;
        }
        checking = true;
        void (async () => {
          try {
            do {
              recheckRequested = false;
              const next = await this.getSessionHistoryQuery(args.sessionDoc);
              if (settled) {
                return;
              }
              latest = next;
              if (hasReplayableEntry(next)) {
                this.deps.logger.debug(
                  `[${args.sessionId}] Replayable history synced after ${Date.now() - startedAtMs}ms (entries=${next.length})`
                );
                finish(next);
                return;
              }
            } while (recheckRequested);
          } catch (error) {
            this.deps.logger.debug(
              `[${args.sessionId}] Replay history check failed: ${formatErrorMessage(error)}`
            );
          } finally {
            checking = false;
          }
        })();
      };

      unsubscribe = subscribe(check);
      timer = setTimeout(() => {
        this.deps.logger.warn(
          `[${args.sessionId}] Session history did not sync within ${timeoutMs}ms; nothing to replay into a fresh ACP session`
        );
        finish(latest);
      }, timeoutMs);
      timer.unref?.();
      check();
    });
  }

  private async isUserTurnCancelled(
    sessionDoc: SessionDocument,
    userTurnId: string | undefined
  ): Promise<boolean> {
    if (!userTurnId) {
      return false;
    }
    const backend = await this.getSessionBackend(sessionDoc, sessionDoc.sessionId);
    // A registered turn already knows its input. Do not rediscover unrelated
    // candidates (or wait for their projection to be rebuilt) on every fence.
    if (backend.kind === 'roost') {
      const input = await backend.readTurn(userTurnId);
      if (input.state === 'invalid' || input.state === 'unavailable')
        throw new Error('Cannot verify the current input');
      return (
        input.state === 'ready' && input.turn.role === 'user' && input.turn.status === 'canceled'
      );
    }
    const history = await backend.readDispatchHistory([userTurnId]);
    return history.some(
      (entry) => entry.id === userTurnId && entry.role === 'user' && entry.status === 'canceled'
    );
  }

  private async getSessionMeta(sessionId: SessionId): Promise<SessionMeta | undefined> {
    return (await this.deps.workspaceDocument.repo.getDocMeta(getSessionRoomId(sessionId)))
      ?.meta as SessionMeta | undefined;
  }

  private async markDispatchCancelled(
    sessionId: SessionId,
    sessionDoc: SessionDocument,
    userTurnId?: string
  ): Promise<void> {
    const cancelledUserMsgId =
      userTurnId ?? (await this.getSessionMeta(sessionId))?.processingUserMsgId;
    if (cancelledUserMsgId)
      await this.settleDispatch(sessionId, sessionDoc, cancelledUserMsgId, 'canceled');
  }

  private async retireInactiveInput(
    sessionId: SessionId,
    inputId: string,
    status: InboxTurnDecision['status']
  ): Promise<void> {
    const meta = await this.getSessionMeta(sessionId);
    if (this.liveTurnId(sessionId) != null) return;
    const patch = terminalDispatchPatch(meta, inputId, status, 'activated');
    if (patch) await this.upsertSessionMeta(sessionId, patch);
  }

  private async settleDispatch(
    sessionId: SessionId,
    sessionDoc: SessionDocument,
    userTurnId: string,
    status: InboxTurnDecision['status']
  ): Promise<void> {
    const outcome = await this.setTerminalUserTurnStatus(sessionId, sessionDoc, userTurnId, status);
    if (!outcome) return;
    const current = await this.getSessionMeta(sessionId);
    const patch = terminalDispatchPatch(current, userTurnId, outcome.status, outcome.authority);
    if (outcome.bound) await this.writeDispatchRetirement(sessionId, patch);
    else if (patch) await this.upsertSessionMeta(sessionId, patch);
  }

  /**
   * Did this turn emit anything the user can see?
   *
   * An ACP prompt that resolves without a single `session/update` produced no
   * answer, no tool call, nothing. The protocol says an upstream failure should
   * come back as a JSON-RPC error — `handleTurnError` classifies those — but an
   * adapter is free to swallow it and resolve the prompt normally, and some do
   * (observed: an over-context request answered with HTTP 400, recorded only in
   * the agent's own session file). Without this check that turn walks the entire
   * success path: `Session chat completed`, status idle, `lastHandledUserMsgId`
   * advanced, and NOTHING in the chat — the user sees an unanswered message and
   * every retry fails the same silent way.
   *
   * Must be read while the turn still owns the ACP update state, i.e. right
   * after the prompt returns and before `finalizeTurn` clears it.
   */
  private async turnProducedVisibleOutput(sessionId: SessionId, turnId: string): Promise<boolean> {
    // No observer wired, or transient state already gone: we cannot tell, and a
    // guess here would fail a turn that actually answered. Fail open.
    return (await this.deps.observePromptContentForTurn?.(sessionId, turnId)) ?? true;
  }

  /**
   * Terminal bookkeeping for a turn that ended without output: a visible notice,
   * a `failed` user turn, and the dispatch pointer still advanced. Advancing it
   * is deliberate — the prompt was delivered and re-dispatching it would spin
   * the same silent failure forever; the notice is what makes it visible.
   */
  private async recordSilentTurnFailure(options: {
    sessionId: SessionId;
    sessionDoc: SessionDocument;
    turnId: string;
    userTurnId?: string;
  }): Promise<void> {
    this.deps.logger.warn(
      `[${options.sessionId}] Turn ${options.turnId} completed without any agent output; ` +
        'recording it as a failed turn instead of a silent completion'
    );
    this.captureTurnFailed(options.sessionId, options.turnId, 'agent_no_output', false);
    await this.recordTurnFailure(
      options.sessionDoc,
      'agent_no_output',
      SILENT_TURN_FAILURE_MESSAGE
    );
    if (options.userTurnId) {
      await this.settleDispatch(
        options.sessionId,
        options.sessionDoc,
        options.userTurnId,
        'failed'
      );
    }
  }

  private resolveGitHubProjectBranch(
    meta: SessionMeta | undefined,
    preferredBranch?: string | null
  ): string {
    return resolveBaseBranchPreference({
      preferredBranch,
      baseBranch: meta?.baseBranch,
      project: meta?.project,
      fallbackBranch: this.deps.preferredBaseBranch,
    });
  }

  /** The session manager rereads Project groups and parents; each read must stay in scope. */
  private encryptedInputGuard(
    authorized: readonly LocalProjectId[]
  ): NonNullable<SessionConfig['authorizeExecutionInputs']> {
    return (input) =>
      this.assertEncryptedScopeWithin(authorized, {
        projects: [input.project],
        projectRuns: [input.projectRun],
        live: null,
      });
  }

  /** Refuse a start whose directories were changed after authorization. */
  private async assertEncryptedScopeWithin(
    authorized: readonly LocalProjectId[],
    input: Parameters<SessionExecutionService['encryptedExecutionScope']>[0]
  ): Promise<void> {
    const allowed = new Set(authorized);
    if ((await this.encryptedExecutionScope(input)).some((id) => !allowed.has(id)))
      throw new Error('e2ee_machine_not_shared: the execution scope changed after authorization');
  }

  /**
   * Encrypted sharing authorizes the local projects a turn can reach, resolved here
   * from machine state, never from the request alone. The live process's own config,
   * synced metadata, the request, a parent Session and Project group members are
   * united: an extra source can only add a project to check, never remove one the
   * machine will use. Directories come from this machine's registry by ID; no
   * requested path is accepted. An empty result is a projectless conversation.
   */
  /** The encrypted sharing scope of an existing session, read from this machine's state. */
  async encryptedSessionExecutionScope(sessionId: SessionId): Promise<LocalProjectId[]> {
    const meta = await (
      await this.deps.workspaceDocument.getOrCreateSessionDoc(sessionId)
    ).getMetaState();
    return await this.encryptedExecutionScope({
      projects: [meta ? this.resolveProjectFromMeta(meta) : undefined],
      projectRuns: [meta?.projectRun],
      parentSessionId: meta?.parentSessionId,
      live: this.deps.sessionManager.getSession(sessionId),
    });
  }

  private async encryptedExecutionScope(input: {
    projects: readonly (ProjectRef | undefined)[];
    projectRuns: readonly (SessionProjectRun | undefined)[];
    parentSessionId?: SessionId;
    live: ISession | null | undefined;
  }): Promise<LocalProjectId[]> {
    const projects = [...input.projects];
    const runs = [...input.projectRuns];
    const own = input.live?.getExecutionScope?.();
    projects.push(own?.project);
    runs.push(own?.projectRun);
    const parentSessionId =
      input.parentSessionId ?? own?.parentSessionId ?? input.live?.getParentSessionId();
    if (parentSessionId) {
      // A child Tab runs in its parent's directories.
      const parent = this.deps.sessionManager.getSession(parentSessionId)?.getExecutionScope?.();
      const parentMeta = await (
        await this.deps.workspaceDocument.getOrCreateSessionDoc(parentSessionId)
      ).getMetaState();
      projects.push(parent?.project, this.resolveProjectFromMeta(parentMeta));
      runs.push(parent?.projectRun, parentMeta?.projectRun);
    }
    const ids = new Set<LocalProjectId>();
    for (const project of projects) if (project?.kind === 'local') ids.add(project.localProjectId);
    const preferLocal = new Set<string>();
    for (const run of runs)
      for (const member of Object.values(run?.members ?? {})) {
        if (member.src.kind === 'local' && member.src.machineId === this.deps.machineId)
          ids.add(member.src.localProjectId);
        if (
          member.repositoryCheckout?.kind === 'local' &&
          member.repositoryCheckout.machineId === this.deps.machineId
        )
          ids.add(member.repositoryCheckout.localProjectId);
        // An unpinned repository Member may use any local copy of that repository.
        if (member.src.kind === 'github' && member.src.preferLocal)
          preferLocal.add(member.src.repoFullName.toLowerCase());
      }
    if (preferLocal.size) {
      const local = await readMachineLocalProjects(
        this.deps.workspaceDocument.repo,
        this.deps.workspaceId,
        this.deps.machineId as MachineId
      );
      for (const row of Object.values(local))
        if (row.githubRepoFullName && preferLocal.has(row.githubRepoFullName.toLowerCase()))
          ids.add(row.id);
    }
    return [...ids].sort();
  }

  private resolveProjectFromMeta(
    meta: SessionMeta | undefined,
    preferredBranch?: string | null
  ): ProjectRef | undefined {
    return resolveProjectFromSessionMeta(meta, preferredBranch, this.deps.preferredBaseBranch);
  }

  private trackInboxNotificationWork(
    sessionId: SessionId,
    runtime: TurnRuntimeState,
    batch: InboxBatch
  ): void {
    try {
      runtime.inboxNotificationWork = {
        userId: batch.userId,
        originTurnIds: this.notificationWork?.originsForBatch(batch) ?? [],
      };
    } catch (error) {
      // Missing notification provenance must not prevent actual work.
      this.deps.logger.warn(
        `[${sessionId}] Cannot read notification origins: ${formatErrorMessage(error)}`
      );
    }
  }

  private claimInboxContinuation(
    gate: EncryptedAgentExecution,
    owner: InboxExecutionHandle,
    input: { sessionId: SessionId; localProjectIds: readonly LocalProjectId[] }
  ): Effect.Effect<import('@/lib/e2ee/agent-execution').EncryptedExecutionClaim, unknown> {
    const self = this;
    const pending = { state: 'pending-evidence' as const };
    return Effect.gen(function* () {
      for (;;) {
        const batch = owner.batch;
        if (!batch) return { state: 'denied' as const };
        const members = yield* self.tryPromise(() => owner.sources());
        const sourceTurnIds = [...new Set(members.flatMap((member) => member.sourceTurnId ?? []))];
        if (!sourceTurnIds.length) return { state: 'denied' as const };
        let refused = new Set<string | undefined>(
          members.some((member) => !member.sourceTurnId) ? [undefined] : []
        );
        if (!refused.size) {
          const result = yield* gate.claimContinuation({
            workspaceId: self.deps.workspaceId,
            sessionId: input.sessionId,
            inputId: batch.inputId,
            requesterUserId: batch.userId,
            sourceTurnIds,
            localProjectIds: [...input.localProjectIds],
          });
          if (result.state !== 'partial') return result;
          refused = new Set(result.denied);
        }
        const drop = members
          .filter((member) => refused.has(member.sourceTurnId))
          .map((member) => member.sequence);
        self.deps.logger.info(
          `[${input.sessionId}] Encrypted continuation keeps ${drop.length} unauthorized result(s) queued`
        );
        if (!(yield* self.tryPromise(() => owner.narrow(drop)))) return pending;
      }
    });
  }

  /** Encrypted starts run as the verified signer; a row's `userId` stays display data. */
  private async verifiedRequesterUserId(
    sessionId: string,
    userTurnId: string | undefined,
    inputConfig: unknown
  ): Promise<string | undefined> {
    const gate = this.deps.encryptedExecution;
    if (!gate?.resolveRequester || !userTurnId) return undefined;
    const requester = await Effect.runPromise(
      gate.resolveRequester({
        workspaceId: this.deps.workspaceId,
        sessionId,
        userTurnId,
        inputConfig,
      })
    ).catch(() => undefined);
    return requester && 'userId' in requester ? requester.userId : undefined;
  }

  private async withVerifiedRequester<
    T extends { sessionId: string; userTurnId?: string; userId: string; acpSessionConfig: unknown },
  >(message: T): Promise<T> {
    const userId = await this.verifiedRequesterUserId(
      message.sessionId,
      message.userTurnId,
      message.acpSessionConfig
    );
    return userId ? { ...message, userId } : message;
  }

  async continueSession(
    rawMessage: SessionChatRequestValidated,
    dispatchOptions?: SessionDispatchOptions
  ): Promise<void> {
    if (this.machineIdentityRestoreSealed) return;
    const message =
      dispatchOptions?.dispatchSource === 'inbox'
        ? rawMessage
        : await this.withVerifiedRequester(rawMessage);
    if (this.machineIdentityRestoreSealed) return;
    if (
      dispatchOptions?.dispatchSource === 'inbox' &&
      (!dispatchOptions.inboxBatch || !this.operationInbox)
    ) {
      throw new Error('INBOX_BATCH_REQUIRED');
    }
    const turn = await this.prepareContinueSessionTurn(message, dispatchOptions);
    if (this.machineIdentityRestoreSealed) return;
    if (
      dispatchOptions?.dispatchSource !== 'inbox' &&
      (await this.markCancelledUserTurnBeforeOwner({
        sessionId: message.sessionId,
        sessionDoc: turn.options.sessionDoc,
        userTurnId: message.userTurnId,
      }))
    ) {
      return;
    }
    const body = dispatchOptions?.onTurnClaimed
      ? (ctx: VisibleSessionTurnContext) =>
          Effect.promise(dispatchOptions.onTurnClaimed!).pipe(
            Effect.flatMap((claimed) =>
              claimed
                ? turn.body(ctx)
                : Effect.fail(
                    new SessionTurnClaimContended({
                      sessionId: message.sessionId,
                      turnId: ctx.turnId,
                    })
                  )
            )
          )
      : turn.body;
    await this.runVisibleSessionTurn(turn.options, body);
  }

  private async prepareContinueSessionTurn(
    message: SessionChatRequestValidated,
    dispatchOptions?: SessionDispatchOptions,
    prepareOptions?: { sessionDoc?: SessionDocument }
  ): Promise<VisibleSessionTurnPlan> {
    const { sessionId, userId, userName, userEmail, userTurnId } = message;
    let acpSessionConfig = message.acpSessionConfig;
    const requiredNativeSessionId =
      normalizeSessionTurnInputConfig(acpSessionConfig)?._lodyAutomation?.nativeSessionId;
    // System-caused turns own an assistant entry, not a user dispatch pointer.
    const executionUserTurnId =
      dispatchOptions?.dispatchSource === 'inbox' || dispatchOptions?.dispatchSource === 'goal'
        ? undefined
        : userTurnId;
    const sessionDoc =
      prepareOptions?.sessionDoc ??
      (await this.deps.workspaceDocument.getOrCreateSessionDoc(sessionId));

    this.deps.touchSession(sessionId);
    this.deps.logger.info(`Session chat received: ${sessionId}`);
    this.deps.logger.debug(`[${sessionId}] Received chat request (userTurnId=${userTurnId})`);

    const incomingProjectBranch =
      message.project?.kind === 'local' ? undefined : message.project?.branch?.trim();
    let session = this.deps.sessionManager.getSession(sessionId);
    let compactInputConfig: SessionTurnInputConfig | null | undefined;
    if (dispatchOptions?.dispatchSource === 'goal' || dispatchOptions?.dispatchSource === 'inbox') {
      // System turns inherit selections, while explicit empty selections still clear them.
      const inherited = this.getActiveInvocationContext(sessionId)?.inputConfig;
      const priorBoundary = this.readInvokingRuntime(sessionId)?.invocation?.compactInputConfig;
      const prior = inherited && (priorBoundary === undefined ? inherited : priorBoundary);
      const selections = prior && projectCompactIdleInputConfig(prior);
      if (!selections)
        this.deps.logger.debug(
          'Automation compact boundary omitted: inherited_config_unavailable',
          { sessionId }
        );
      acpSessionConfig = {
        ...acpSessionConfig,
        ...(session?.getMcpServerIds ? { mcpServerIds: [...session.getMcpServerIds()] } : {}),
        ...(session?.getMemoryBinding ? { memory: session.getMemoryBinding() } : {}),
        ...Object.fromEntries(
          Object.entries(acpSessionConfig).filter(([, value]) => value !== undefined)
        ),
        prompt: acpSessionConfig.prompt,
        cliType: acpSessionConfig.cliType,
        agentType: acpSessionConfig.agentType,
      };
      const provided = projectCompactIdleInputConfig(acpSessionConfig);
      compactInputConfig =
        selections && provided
          ? {
              ...normalizeSessionTurnInputConfig(selections),
              ...normalizeSessionTurnInputConfig(provided),
            }
          : null;
      if (!provided)
        this.deps.logger.warn('Automation compact boundary omitted: input_config_invalid', {
          sessionId,
        });
    }
    let project: ProjectRef | undefined = message.project;
    // Encrypted turns start from the metadata they were authorized with, never a later read.
    let authorized: { ids: readonly LocalProjectId[]; meta: SessionMeta | undefined } | undefined;
    const acpReplaySuppression = this.createAcpReplaySuppressionResource(sessionId);

    let replayPromptResult: ReplayPromptResult | null = null;
    let usedHistoryReplay = false;
    let handoverPlan: TurnHandoverPlan = { kind: 'none' };
    const self = this;
    const canRestorePreserveRequiredNativeSession = (checkArgs: {
      readonly meta: SessionMeta | undefined;
      readonly handoverPlan: TurnHandoverPlan;
    }): boolean => {
      if (!requiredNativeSessionId) return true;
      if (isActiveHandoverPlan(checkArgs.handoverPlan)) return false;
      if (isAgentIdentityDifferent({ base: checkArgs.meta, candidate: acpSessionConfig })) {
        return false;
      }
      const resolved = resolveRestoreAcpPlan({
        requestedResumeSessionId: acpSessionConfig.resume,
        meta: checkArgs.meta,
      });
      const planResumeSessionId =
        resolved.plan.kind === 'resume' ? resolved.plan.acpSessionId : undefined;
      return (
        resolved.storedOwnedAcpSessionId === requiredNativeSessionId &&
        planResumeSessionId === requiredNativeSessionId
      );
    };
    const turnErrorContext: VisibleSessionTurnUnhandledErrorContext = {
      code: 'session_chat_failed',
      describe: (error) =>
        `[${sessionId}] Failed to process chat request: ${formatErrorMessage(error)}`,
    };
    const turnAnalytics: VisibleSessionTurnAnalytics = {
      dispatchMode: 'continue',
      inputBlockCount: resolveSessionExecutionInputBlocks(acpSessionConfig).length,
      ...(acpSessionConfig.cliType ? { cliType: acpSessionConfig.cliType } : {}),
      ...(acpSessionConfig.agentType ? { agentType: acpSessionConfig.agentType } : {}),
      ...(dispatchOptions?.dispatchSource
        ? { dispatchSource: dispatchOptions.dispatchSource }
        : {}),
    };

    const restoreMissingSession = Effect.fnUntraced(function* (
      ctx: VisibleSessionTurnContext,
      precomputedPlan?: TurnHandoverPlan
    ): Effect.fn.Return<ISession, unknown, Scope.Scope> {
      const current = yield* self.tryPromise(() => sessionDoc.getMetaState());
      const frozen = authorized?.meta;
      const meta: SessionMeta | undefined =
        authorized && current
          ? {
              ...current,
              project: frozen?.project,
              projectRun: frozen?.projectRun,
              parentSessionId: frozen?.parentSessionId,
            }
          : current;
      project = project ?? self.resolveProjectFromMeta(meta, message.project?.branch);
      const localProjectId = project?.kind === 'local' ? project.localProjectId : undefined;
      const restoreWorkdir = localProjectId
        ? ((yield* self.tryPromise(() => self.resolveLocalProjectWorkdirForTurn(localProjectId))) ??
          undefined)
        : undefined;
      // A resume never stops on its repositories: the session manager warns and degrades.
      if (project?.kind === 'local' && !restoreWorkdir)
        self.deps.logger.warn(
          `[${sessionId}] Local project not found in workspace: ${project.localProjectId}`
        );
      if (meta?.isArchived) {
        self.deps.logger.warn(`[${sessionId}] Session is archived; refusing to resume chat`);
        return yield* self.recordKnownChatFailureAndHaltEffect({
          sessionId,
          sessionDoc,
          userTurnId: executionUserTurnId,
          reason: 'session_archived',
          message: 'Session is archived',
        });
      }

      if (
        requiredNativeSessionId &&
        isAgentIdentityDifferent({ base: meta, candidate: acpSessionConfig })
      ) {
        return yield* Effect.fail(new Error('AUTOMATION_NATIVE_SESSION_CHANGED'));
      }

      const nextHandoverPlan =
        precomputedPlan ??
        (yield* self.prepareSessionTurnHandover({
          sessionId,
          sessionDoc,
          meta: meta ?? undefined,
          acpSessionConfig,
          executionUserTurnId,
          messageUserTurnId: message.userTurnId,
          failureUserTurnId: executionUserTurnId,
        }));
      handoverPlan = nextHandoverPlan;

      if (!canRestorePreserveRequiredNativeSession({ meta, handoverPlan: nextHandoverPlan })) {
        return yield* Effect.fail(new Error('AUTOMATION_NATIVE_SESSION_CHANGED'));
      }

      const restoreTarget = {
        agentConfigId: meta?.agentConfigId,
        codexAuth: undefined as SessionConfig['codexAuth'],
        accountProfile: undefined as SessionConfig['accountProfile'],
        profileSharedAssets: undefined as SessionConfig['profileSharedAssets'],
        env: undefined as Record<string, string> | undefined,
        customAcp: acpSessionConfig.customAcp,
        runtimeOverrides: acpSessionConfig.runtimeOverrides,
        magpieGatewayUrl: acpSessionConfig.magpieGatewayUrl,
      };
      let restorePlan: ReturnType<typeof resolveRestoreAcpPlan>['plan'];

      if (nextHandoverPlan.kind === 'switch') {
        applySwitchLaunchOverlay(restoreTarget, nextHandoverPlan.launchOverlay, acpSessionConfig);
        restorePlan = { kind: 'fresh' as const };
        self.deps.logger.debug(
          `[${sessionId}] Agent switch target resolved (from=${meta?.agentConfigId ?? `${meta?.cliType ?? 'unknown'}/${meta?.agentType ?? 'unknown'}`} to=${restoreTarget.agentConfigId ?? 'none'} replayMessages=${nextHandoverPlan.replay?.stats.messagesIncluded ?? 0})`
        );
      } else {
        const storedLaunchConfig = yield* self.tryPromise(() =>
          resolveSessionLaunchConfig({
            workspaceDocument: self.deps.workspaceDocument,
            machineId: self.deps.machineId,
            sessionId,
            sessionMeta: meta ?? undefined,
            logger: self.deps.logger,
          })
        );
        restoreTarget.env = storedLaunchConfig.config?.env;
        restoreTarget.codexAuth = storedLaunchConfig.config?.codexAuth;
        restoreTarget.accountProfile = storedLaunchConfig.config?.accountProfile;
        restoreTarget.profileSharedAssets = storedLaunchConfig.config?.profileSharedAssets;
        restoreTarget.customAcp =
          acpSessionConfig.customAcp ?? storedLaunchConfig.config?.customAcp ?? undefined;
        restoreTarget.runtimeOverrides =
          acpSessionConfig.runtimeOverrides ??
          storedLaunchConfig.config?.runtimeOverrides ??
          undefined;
        restoreTarget.magpieGatewayUrl =
          acpSessionConfig.magpieGatewayUrl ?? storedLaunchConfig.config?.magpieGatewayUrl;
        self.deps.logger.debug(
          `[${sessionId}] Resume env resolved (agentConfigId=${meta?.agentConfigId ?? 'none'} source=${storedLaunchConfig.source} keys=${restoreTarget.env ? Object.keys(restoreTarget.env).length : 0})`
        );

        restorePlan =
          nextHandoverPlan.kind === 'recover'
            ? { kind: 'fresh' as const }
            : resolveRestoreAcpPlan({
                requestedResumeSessionId: acpSessionConfig.resume,
                meta: meta ?? undefined,
              }).plan;
      }
      const restoreSource =
        restorePlan.kind === 'resume'
          ? restorePlan.source
          : restorePlan.kind === 'materialize-fork'
            ? 'pending-fork'
            : 'none';
      const restoreTargetId =
        restorePlan.kind === 'resume'
          ? restorePlan.acpSessionId
          : restorePlan.kind === 'materialize-fork'
            ? restorePlan.pendingAcpFork.sourceAcpSessionId
            : 'none';

      self.deps.logger.debug(
        `[${sessionId}] Session not found in memory; restoring (project=${
          project?.kind === 'github'
            ? project.repoFullName
            : project?.kind === 'gitlab'
              ? `gitlab:${project.remoteRepo.repoPath}`
              : project?.kind === 'local'
                ? `local:${project.localProjectId}`
                : 'none'
        } plan=${restorePlan.kind} resumeSource=${restoreSource} targetId=${restoreTargetId})`
      );

      self.deps.setSessionActivePresencePhase(sessionId, 'resuming');
      yield* self.tryPromise(() =>
        sessionDoc.setStatus(SessionStatusFactory.initializing('resuming'))
      );
      self.deps.logger.debug(
        `[${sessionId}] Resuming status published; preparing session restore (plan=${restorePlan.kind} resumeSource=${restoreSource} targetId=${restoreTargetId})`
      );
      // Resuming an ACP process must not resolve or switch branches in a
      // local project. That is true both for the registered project directory
      // and for an existing session worktree: the user's current branch is
      // part of the workspace state being resumed.
      const restoreBranch = project?.branch?.trim() || meta?.baseBranch?.trim() || undefined;
      const restoreIsCollabRequest = readSessionBotContextKind(meta) === 'collab_request';
      const restoreBotBootstrap = yield* self.tryPromise(() =>
        resolveBotSessionBootstrap(self.deps.workspaceDocument.repo, message.workspaceId, meta, {
          readMemoryBootstrap: self.deps.readMemoryBootstrap,
          listConnectedChannels: self.deps.listBotConnectedChannels,
          requesterUserId: userId,
          explicitMemory: acpSessionConfig.memory,
        })
      );
      const restoreMemory = resolveEffectiveTurnMemoryBinding({
        isBot: isBotSession(meta),
        isCollabRequest: restoreIsCollabRequest,
        explicitMemory: acpSessionConfig.memory,
        defaultMemory: restoreBotBootstrap.defaultMemory,
      });
      const restoreConfig: SessionConfig = {
        projectRun: meta?.projectRun,
        systemPrompt: restoreBotBootstrap.systemPrompt,
        exposeBotTools: restoreBotBootstrap.exposeBotTools,
        sessionId,
        agentConfigId: restoreTarget.agentConfigId,
        codexAuth: restoreTarget.codexAuth,
        accountProfile: restoreTarget.accountProfile,
        profileSharedAssets: restoreTarget.profileSharedAssets,
        workspaceId: message.workspaceId,
        agentCliType: acpSessionConfig.cliType,
        agentType: acpSessionConfig.agentType,
        modelId: acpSessionConfig.modelId,
        configOptionValues: acpSessionConfig.configOptionValues,
        memory: restoreMemory,
        mcpServerIds: restoreIsCollabRequest
          ? []
          : (acpSessionConfig.mcpServerIds ?? [...restoreBotBootstrap.defaultMcpServerIds]),
        customAcp: restoreTarget.customAcp,
        runtimeOverrides: restoreTarget.runtimeOverrides,
        magpieGatewayUrl: restoreTarget.magpieGatewayUrl,
        requesterUserId: userId,
        machineId: self.deps.machineId,
        assumeDocExisting: true,
        env: restoreTarget.env,
        githubRepo: resolveProjectGitHubRepo(project),
        branch: restoreBranch,
        restoreBranchName: meta?.branchName?.trim() || undefined,
        project,
        resume: true,
        workdir: restoreWorkdir,
        parentSessionId: meta?.parentSessionId,
        userName,
        userEmail,
        onPresencePhase: (phase, detail) => {
          if (
            self.turnControl.get(sessionId)?.data === ctx.runtime &&
            !ctx.runtime.initializationStalled &&
            !ctx.runtime.cancelRequested
          )
            self.deps.setSessionActivePresencePhase(sessionId, phase, detail);
        },
        onStartStage: (stage) => {
          if (self.turnControl.get(sessionId)?.data === ctx.runtime) ctx.runtime.startStage = stage;
        },
      };

      if (authorized) {
        const allowed = authorized.ids;
        yield* self.tryPromise(() =>
          self.assertEncryptedScopeWithin(allowed, {
            projects: [project],
            projectRuns: [restoreConfig.projectRun],
            parentSessionId: restoreConfig.parentSessionId,
            live: null,
          })
        );
        restoreConfig.authorizeExecutionInputs = self.encryptedInputGuard(allowed);
      }
      const deferSwitchPersistence = isActiveHandoverPlan(nextHandoverPlan);
      const restoreAttempt = Effect.gen(function* () {
        if (restorePlan.kind !== 'fresh') {
          yield* acpReplaySuppression.acquire;
        }
        self.deps.logger.debug(
          `[${sessionId}] Session restore createSession started (plan=${restorePlan.kind} targetId=${restoreTargetId}${
            restorePlan.kind === 'materialize-fork'
              ? ` forkSessionTurnId=${restorePlan.pendingAcpFork.forkSessionTurnId}`
              : ''
          })`
        );
        const started = yield* self.openSessionWithRecovery({
          sessionId,
          runtime: ctx.runtime,
          config: restoreConfig,
          createOptions: deferSwitchPersistence
            ? { deferAcpSessionIdPersistence: true }
            : restorePlan.kind === 'materialize-fork'
              ? {
                  forkSessionId: restorePlan.pendingAcpFork.sourceAcpSessionId,
                  forkSessionTurnId: restorePlan.pendingAcpFork.forkSessionTurnId,
                }
              : {
                  resumeSessionId:
                    restorePlan.kind === 'resume' ? restorePlan.acpSessionId : undefined,
                  requireExactResume: !!requiredNativeSessionId,
                },
          retryTransientErrors: true,
          retryDegradedStartup: restorePlan.kind !== 'materialize-fork',
          trackPendingSession: ctx.trackPendingSession,
          bindSession: ctx.bindSession,
          abortIfCancelled: ctx.abortIfCancelled,
        });
        const recoveredSession = started.session;
        self.deps.logger.debug(
          `[${sessionId}] Session restore createSession returned (acpSessionId=${recoveredSession.acpSessionId ?? 'null'})`
        );
        const actual = recoveredSession.acpSessionId ?? null;
        if (requiredNativeSessionId && actual !== requiredNativeSessionId)
          return yield* Effect.fail(new Error('AUTOMATION_NATIVE_RESUME_UNCONFIRMED'));
        if (isActiveHandoverPlan(nextHandoverPlan)) {
          if (nextHandoverPlan.replay && nextHandoverPlan.replay.stats.messagesIncluded > 0) {
            replayPromptResult = nextHandoverPlan.replay;
            usedHistoryReplay = true;
            self.deps.logger.debug(
              `[${sessionId}] Built replay prompt for agent switch (chars=${nextHandoverPlan.replay.stats.usedChars} messages=${nextHandoverPlan.replay.stats.messagesIncluded} omitted=${nextHandoverPlan.replay.stats.messagesOmitted ?? 0} paths=${nextHandoverPlan.replay.stats.pathsCount} truncated=${nextHandoverPlan.replay.stats.truncated})`
            );
          } else {
            replayPromptResult = null;
            usedHistoryReplay = false;
          }
        } else if (restorePlan.kind === 'resume') {
          self.deps.logger.debug(
            `[${sessionId}] Session restore result (requestedAcpSessionId=${restorePlan.acpSessionId} actualAcpSessionId=${actual ?? 'null'} resumed=${actual === restorePlan.acpSessionId ? 'yes' : 'no'})`
          );
        } else if (restorePlan.kind === 'materialize-fork') {
          self.deps.logger.debug(
            `[${sessionId}] Deferred ACP fork materialized (sourceAcpSessionId=${restorePlan.pendingAcpFork.sourceAcpSessionId} forkSessionTurnId=${restorePlan.pendingAcpFork.forkSessionTurnId} actualAcpSessionId=${actual ?? 'null'})`
          );
        } else {
          self.deps.logger.debug(
            `[${sessionId}] Session restore result (requestedAcpSessionId=none actualAcpSessionId=${actual ?? 'null'})`
          );

          // An earlier turn can fail before ACP owns its prompt (for example
          // while its process is starting). There is then no ACP session id
          // to resume, even though the user turn is durable in Loro history.
          // This freshly created ACP session has no knowledge of that turn,
          // so reconstruct its context before sending the current request.
          {
            replayPromptResult = yield* self.tryPromise(() =>
              self.buildHistoryReplay(sessionDoc, message.userTurnId)
            );
            if (replayPromptResult.stats.messagesIncluded > 0) {
              usedHistoryReplay = true;
              self.deps.logger.debug(
                `[${sessionId}] Built replay prompt for fresh ACP restore (chars=${replayPromptResult.stats.usedChars} messages=${replayPromptResult.stats.messagesIncluded} paths=${replayPromptResult.stats.pathsCount} truncated=${replayPromptResult.stats.truncated} terminalOmitted=${replayPromptResult.stats.terminalOmitted} thinkingOmitted=${replayPromptResult.stats.thinkingOmitted})`
              );
            } else {
              replayPromptResult = null;
            }
          }
        }
        return recoveredSession;
      });

      return yield* restoreAttempt.pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            yield* ctx.abortIfCancelled();
            if (requiredNativeSessionId) return yield* Effect.fail(error);
            // An expired credential is recoverable and session-scoped: the
            // agent's transcript is still on disk and `loadSession` works
            // again once the user signs back in. The fallback below would
            // instead create a fresh ACP session and overwrite
            // `meta.acpSessionId`, permanently detaching this session from
            // that transcript over a failure that fixes itself. Ask for
            // sign-in and keep the resume pointer intact.
            const needsAuthentication =
              error instanceof AcpAuthenticationRequiredError ||
              isAuthenticationRequiredACPError(error);
            const shouldFallbackToReplay =
              !needsAuthentication &&
              !isNonSessionResourceNotFoundACPError(error) &&
              ((restorePlan.kind === 'resume' && isAcpResumeError(error)) ||
                (restorePlan.kind === 'materialize-fork' && isAcpForkError(error)));

            if (shouldFallbackToReplay) {
              self.deps.logger.debug(
                `[${sessionId}] ACP ${restorePlan.kind === 'materialize-fork' ? 'deferred fork' : 'resume'} failed, attempting fallback with chat history replay`
              );
              yield* acpReplaySuppression.release;

              // Built BEFORE the replacement session exists. Creating it
              // first persists a new `acpSessionId`, so discovering only
              // afterwards that there is nothing to replay would already have
              // destroyed the last pointer back to the agent's transcript.
              const replayHistory = yield* self.tryPromise(() =>
                self.waitForReplayableHistory({
                  sessionId,
                  sessionDoc,
                  excludeTurnId: message.userTurnId,
                })
              );
              const fallbackReplay =
                replayHistory.length > 0
                  ? yield* self.tryPromise(() =>
                      self.buildHistoryReplay(sessionDoc, message.userTurnId)
                    )
                  : null;

              if (!fallbackReplay || fallbackReplay.stats.messagesIncluded === 0) {
                // A session that had a resumable ACP session necessarily had
                // prior turns, so an empty local history means this machine's
                // history CRDT has not caught up rather than that the
                // conversation is empty. Replacing the agent silently here is
                // what turns "resume failed" into "the agent forgot
                // everything", so fail the turn and keep the pointer.
                self.deps.logger.error(
                  `[${sessionId}] Refusing context-free fallback restore (plan=${restorePlan.kind} targetId=${restoreTargetId} historyEntries=${replayHistory.length})`
                );
                return yield* self.recordKnownChatFailureAndHaltEffect({
                  sessionId,
                  sessionDoc,
                  userTurnId: executionUserTurnId,
                  reason: 'session_restore_failed',
                  message: CONTEXT_FREE_RESTORE_MESSAGE,
                });
              }

              const fallbackConfig: SessionConfig = {
                ...restoreConfig,
              };

              const fallbackAttempt = Effect.gen(function* () {
                self.deps.logger.debug(`[${sessionId}] Fallback restore createSession started`);
                const checkedFallbackSession = (yield* self.openSessionWithRecovery({
                  sessionId,
                  runtime: ctx.runtime,
                  config: fallbackConfig,
                  retryTransientErrors: false,
                  retryDegradedStartup: false,
                  trackPendingSession: ctx.trackPendingSession,
                  bindSession: ctx.bindSession,
                  abortIfCancelled: ctx.abortIfCancelled,
                })).session;
                self.deps.logger.debug(
                  `[${sessionId}] Fallback restore createSession returned (acpSessionId=${checkedFallbackSession.acpSessionId ?? 'null'})`
                );
                usedHistoryReplay = true;
                replayPromptResult = fallbackReplay;

                self.deps.logger.debug(
                  `[${sessionId}] Built replay prompt (chars=${fallbackReplay.stats.usedChars} messages=${fallbackReplay.stats.messagesIncluded} paths=${fallbackReplay.stats.pathsCount} truncated=${fallbackReplay.stats.truncated} terminalOmitted=${fallbackReplay.stats.terminalOmitted} thinkingOmitted=${fallbackReplay.stats.thinkingOmitted})`
                );
                return checkedFallbackSession;
              });

              return yield* fallbackAttempt.pipe(
                Effect.catch((fallbackError) =>
                  Effect.gen(function* () {
                    yield* ctx.abortIfCancelled();
                    const fallbackNeedsAuthentication =
                      fallbackError instanceof AcpAuthenticationRequiredError ||
                      isAuthenticationRequiredACPError(fallbackError);
                    const fallbackErrMessage = fallbackNeedsAuthentication
                      ? formatReportedError(fallbackError)
                      : describeSessionStartFailure(
                          ctx.runtime.startStage,
                          formatReportedError(fallbackError)
                        );
                    self.deps.logger.error(
                      `[${sessionId}] Fallback restore also failed: ${fallbackErrMessage}`,
                      fallbackError
                    );
                    return yield* self.recordKnownChatFailureAndHaltEffect({
                      sessionId,
                      sessionDoc,
                      userTurnId: executionUserTurnId,
                      reason: fallbackNeedsAuthentication
                        ? 'acp_auth_required'
                        : 'session_restore_failed',
                      message: fallbackErrMessage,
                    });
                  })
                )
              );
            }

            yield* acpReplaySuppression.release;
            const failureMessage = needsAuthentication
              ? formatErrorMessage(error)
              : describeSessionStartFailure(ctx.runtime.startStage, formatReportedError(error));
            self.deps.logger.error(
              `[${sessionId}] Failed to restore session for chat: ${failureMessage}`,
              error
            );
            return yield* self.recordKnownChatFailureAndHaltEffect({
              sessionId,
              sessionDoc,
              userTurnId: executionUserTurnId,
              // `needsAuthentication` also covers a provider auth failure that
              // arrives wrapped as `[ACP_RESUME_FAILED] …`; without it the UI
              // reports a generic restore failure and offers no way to sign in.
              reason: needsAuthentication ? 'acp_auth_required' : 'session_restore_failed',
              message: failureMessage,
            });
          })
        )
      );
    });

    const runReadySessionTurn = Effect.fnUntraced(function* (
      readySession: ISession,
      ctx: VisibleSessionTurnContext
    ): Effect.fn.Return<void, unknown, Scope.Scope> {
      const { turnId, runtime, abortIfCancelled, openAssistantEntry, prompt } = ctx;
      if (requiredNativeSessionId && readySession.acpSessionId !== requiredNativeSessionId)
        yield* Effect.fail(new Error('AUTOMATION_NATIVE_SESSION_CHANGED'));
      let activeSession = readySession;
      let staleAcpPromptRecoveryAttempted = false;

      // A requester switch re-derives commit identity for this turn only;
      // failures fall back to default owner/requester rules without blocking the turn.
      let readyWorkdir: string | undefined;
      try {
        readyWorkdir = readySession.getWorkdir();
      } catch {
        readyWorkdir = undefined;
      }
      const gitIdentityOptions = yield* self.tryPromise(async (signal) => {
        try {
          return await self.deps.sessionManager.resolveGitIdentityOptions(
            message.userId,
            signal,
            sessionId,
            readyWorkdir
          );
        } catch {
          signal.throwIfAborted();
          return {
            preferMachineIdentity: message.userId === self.deps.userId,
          };
        }
      });
      const bindReadySession = (nextSession: ISession): void => {
        activeSession = nextSession;
        session = nextSession;
        ctx.bindSession(nextSession);
        nextSession.updateGitIdentity(userName, userEmail, message.userId, gitIdentityOptions);
      };

      const sessionInputBlocks = resolveSessionExecutionInputBlocks(acpSessionConfig);
      const authoredSessionInputBlocks = normalizeSessionInputBlocks(
        acpSessionConfig.inputBlocks,
        ''
      );
      const buildPromptBlocksForCurrentResumeState = (): Promise<ContentBlock[]> =>
        traceAsync(
          self.deps.logger,
          'execution.build_acp_prompt_blocks',
          { sessionId, turnId, inputBlocks: sessionInputBlocks.length },
          async () =>
            await self.deps.buildAcpPromptBlocks({
              requesterUserId: message.userId,
              workspaceId: message.workspaceId,
              sessionId,
              userTurnId: message.userTurnId,
              inputBlocks: sessionInputBlocks,
              authoredInputBlocks: authoredSessionInputBlocks,
              issuePRMentions: acpSessionConfig.issuePRMentions,
              replayPromptText:
                usedHistoryReplay && replayPromptResult?.promptText
                  ? replayPromptResult.promptText
                  : undefined,
            })
        );

      const maybeRecordHistoryReplayNotice = Effect.fnUntraced(function* (): Effect.fn.Return<
        void,
        unknown,
        never
      > {
        if (isActiveHandoverPlan(handoverPlan)) {
          return undefined;
        }
        if (!usedHistoryReplay || !replayPromptResult) {
          return undefined;
        }
        const history = yield* self.tryPromise(() => self.getSessionHistoryQuery(sessionDoc));
        if (hasRecentResumeNotice(history as SessionHistoryInput[])) {
          return undefined;
        }

        type SessionHistoryItemInput = NonNullable<SessionHistoryInput['items']>[number];
        const noticeMeta = replayPromptResult.noticeMeta;
        const noticeItem: SessionHistoryItemInput =
          noticeMeta && Object.keys(noticeMeta).length > 0
            ? {
                type: 'system_notice',
                text: undefined,
                name: 'resume_from_external_chat_history',
                meta: noticeMeta,
              }
            : {
                type: 'system_notice',
                text: undefined,
                name: 'resume_from_external_chat_history',
              };
        const now = getServerNow();
        const systemNotice: SessionHistoryInput = {
          id: `system-notice-${randomUUID()}`,
          role: 'system',
          timestamp: new Date(now).toISOString(),
          read: undefined,
          userId: undefined,
          fileDiff: [],
          items: [noticeItem],
        };
        const backend = yield* self.tryPromise(() => self.getSessionBackend(sessionDoc, sessionId));
        yield* self.tryPromise(() =>
          backend.applyHistoryAction({
            kind: 'upsert-turn',
            turn: systemNotice,
            beforeLastUser: true,
          })
        );
        return undefined;
      });

      const applyPromptConfig = (
        targetSession: ISession,
        triggerReason: 'initial' | 'stale_acp_recovery' | 'owner_change'
      ): Effect.Effect<void, unknown, never> => {
        const targetAgentConfigId =
          handoverPlan.kind === 'switch' ? (handoverPlan.targetAgentConfigId ?? null) : undefined;
        return self.tryPromise((signal) =>
          traceAsync(
            self.deps.logger,
            'execution.apply_acp_mode_model',
            { sessionId, turnId, triggerReason },
            async () => {
              await self.deps.applyAcpModeAndModel(
                targetSession,
                {
                  ...acpSessionConfig,
                  configOptionValues: acpSessionConfig.configOptionValues,
                },
                {
                  sessionDoc,
                  basedOnUserTurnId: executionUserTurnId,
                  ...(targetAgentConfigId !== undefined
                    ? { agentConfigId: targetAgentConfigId }
                    : {}),
                  ...(dispatchOptions?.goalControl || dispatchOptions?.dispatchSource === 'goal'
                    ? { skipProviderSessionDefaults: true }
                    : {}),
                  signal,
                }
              );
            }
          )
        );
      };

      const validatePromptCredentials = (
        targetSession: ISession,
        triggerReason: 'initial' | 'stale_acp_recovery' | 'owner_change'
      ) =>
        self.tryPromise(() =>
          traceAsync(
            self.deps.logger,
            'execution.validate_credentials',
            { sessionId, turnId, triggerReason },
            () =>
              self.deps.sessionManager.validateSessionCredentials(
                targetSession,
                userId,
                triggerReason === 'initial' ? 'replace-before-prompt' : undefined
              )
          )
        );

      const restoreRetiredSession = Effect.fnUntraced(function* () {
        runtime.cancellationDrain = undefined;
        session = null;
        runtime.session = undefined;
        runtime.pendingSession = undefined;
        yield* abortIfCancelled();
        const replacement = yield* restoreMissingSession(ctx);
        bindReadySession(replacement);
        yield* acpReplaySuppression.release;
        return replacement;
      });

      // Inbox has already crossed its durable start fence before prompt submission.
      // A disconnected transport with no observed output cannot prove non-consumption.
      // Encrypted turns also retain their start evidence instead of retrying an
      // uncertain submission. Ordinary turns keep their bounded recovery.
      const promptWithStaleACPRecovery = (
        promptBlocks: ContentBlock[]
      ): Effect.Effect<void, unknown, Scope.Scope> =>
        prompt(promptBlocks).pipe(
          Effect.catch((error) =>
            Effect.gen(function* () {
              const hasPromptEvents =
                (self.deps.hasPromptEventsForTurn?.(sessionId, runtime.turnId) ?? true) ||
                runtime.submissionOutcome?.status === 'inserted';
              const failureClassification = classifyTurnSubmissionFailure(
                error,
                runtime.submissionOutcome
              );
              if (
                self.deps.encryptedWorkspace ||
                Boolean(self.deps.encryptedExecution) ||
                dispatchOptions?.dispatchSource === 'inbox' ||
                Boolean(dispatchOptions?.inboxBatch) ||
                Boolean(ctx.runtime.inboxOwner?.batch) ||
                runtime.turnId !== turnId ||
                !shouldRecoverStaleACPConnectionPrompt({
                  error,
                  alreadyAttempted: staleAcpPromptRecoveryAttempted,
                  hasPromptOutput: hasPromptEvents,
                  isHandoverTurn: isActiveHandoverPlan(handoverPlan),
                  submissionOutcome: failureClassification.outcome,
                })
              ) {
                return yield* Effect.fail(error);
              }

              staleAcpPromptRecoveryAttempted = true;
              const hadHistoryReplay = usedHistoryReplay;
              self.deps.logger.warn(
                `[${sessionId}] ACP prompt failed because the connection was stale; restoring session before one retry`
              );
              yield* abortIfCancelled();
              // Replacing this runtime continues the same logical turn. Ordinary
              // termination publishes agent-death events that finalize its history
              // owner before the replacement prompt can produce output. Keep the
              // old runtime bound until retirement succeeds, so failed cleanup is
              // still owned by the disconnected-execution finalizer.
              runtime.disconnectedTransport = true;
              yield* self.tryPromise(() =>
                self.deps.sessionManager.retireSessionForReconfiguration(activeSession)
              );
              runtime.disconnectedTransport = false;
              const restoredSession = yield* restoreRetiredSession();
              self.deps.setSessionActivePresencePhase(sessionId, 'thinking');
              yield* self.tryPromise(() => sessionDoc.setStatus(SessionStatusFactory.running()));
              self.scheduleLiveActivitySummarySync(userId, {
                sessionId,
                triggerReason: 'stale_acp_recovery',
                status: 'running',
              });
              yield* applyPromptConfig(restoredSession, 'stale_acp_recovery');
              yield* maybeRecordHistoryReplayNotice();
              yield* validatePromptCredentials(restoredSession, 'stale_acp_recovery');

              let retryPromptBlocks = promptBlocks;
              if (usedHistoryReplay && !hadHistoryReplay && replayPromptResult?.promptText) {
                retryPromptBlocks = yield* self.tryPromise(() =>
                  buildPromptBlocksForCurrentResumeState()
                );
              }

              runtime.promptFailed = false;
              yield* abortIfCancelled();
              return yield* prompt(retryPromptBlocks);
            })
          )
        );

      bindReadySession(readySession);
      yield* acpReplaySuppression.release;
      self.deps.setSessionActivePresencePhase(sessionId, 'thinking');
      yield* self.tryPromise(() => sessionDoc.setStatus(SessionStatusFactory.running()));
      self.scheduleLiveActivitySummarySync(userId, {
        sessionId,
        triggerReason: 'chat_dispatch',
        status: 'running',
      });

      const promptBlocksPromise = buildPromptBlocksForCurrentResumeState();
      void promptBlocksPromise.catch(() => undefined);

      yield* applyPromptConfig(activeSession, 'initial');
      yield* maybeRecordHistoryReplayNotice();

      yield* abortIfCancelled();

      let promptBlocks = yield* self.tryPromise(() => promptBlocksPromise);

      yield* abortIfCancelled();

      const ownerChanged =
        (yield* validatePromptCredentials(activeSession, 'initial')) === 'retired';
      if (ownerChanged) {
        const replacement = yield* restoreRetiredSession();
        yield* applyPromptConfig(replacement, 'owner_change');
        yield* maybeRecordHistoryReplayNotice();
        promptBlocks = yield* self.tryPromise(buildPromptBlocksForCurrentResumeState);
        yield* validatePromptCredentials(replacement, 'owner_change');
      }
      runtime.project = project;

      yield* abortIfCancelled();

      yield* openAssistantEntry();

      yield* abortIfCancelled();

      // Owner handoff and cross-agent switch permit one submission without auto-retry.
      const singleSubmissionOnly = ownerChanged || isActiveHandoverPlan(handoverPlan);
      yield* self.runHandoverPrompt({
        sessionId,
        sessionDoc,
        plan: handoverPlan,
        acpSessionId: activeSession.acpSessionId,
        promptState: {
          hasPromptStarted: () => runtime.promptStarted === true,
          getSubmissionOutcome: () => runtime.submissionOutcome,
          hasPriorPromptAttempt: () => staleAcpPromptRecoveryAttempted,
        },
        runPrompt: singleSubmissionOnly
          ? prompt(promptBlocks)
          : promptWithStaleACPRecovery(promptBlocks),
      });

      const completedTurnId = runtime.turnId;
      const completedUserTurnId = runtime.userTurnId ?? executionUserTurnId;
      const completedRequesterUserId = runtime.invocation?.requesterUserId ?? userId;
      // Read before finalization clears the turn's ACP update state.
      const producedOutput = yield* self.tryPromise(() =>
        self.turnProducedVisibleOutput(sessionId, completedTurnId)
      );

      yield* self.tryPromise(() =>
        traceAsync(
          self.deps.logger,
          'execution.mark_prompt_completed',
          { sessionId, turnId: completedTurnId },
          async () => await self.markPromptWorkingEnded(sessionId, sessionDoc, completedUserTurnId)
        )
      );

      yield* abortIfCancelled();

      yield* runtime.handle.setPhase('finalizing');
      yield* self.tryPromise((signal) =>
        traceAsync(
          self.deps.logger,
          'execution.finalize_turn',
          { sessionId, turnId: completedTurnId },
          async () =>
            await self.finalizeTurn({
              userTurnId: completedUserTurnId,
              stopReason: runtime.pluginStopReason,
              sessionId,
              session: activeSession,
              sessionDoc,
              turnId: completedTurnId,
              project,
              producedOutput,
              isTurnCancelled: () => runtime.cancelRequested,
              abortSignal: signal,
            })
        )
      );
      runtime.finalizeCompleted = true;

      yield* abortIfCancelled();

      const agentCancelledWithoutStop =
        runtime.pluginStopReason === 'cancelled' && !runtime.cancelRequested;
      if (agentCancelledWithoutStop) {
        yield* self.tryPromise(() => self.recordTurnCancelledByAgent(sessionId, completedTurnId));
        if (completedUserTurnId) {
          yield* self.tryPromise(() =>
            self.markDispatchCancelled(sessionId, sessionDoc, completedUserTurnId)
          );
        }
      } else if (!producedOutput) {
        runtime.promptFailed = true;
        yield* self.tryPromise(() =>
          traceAsync(
            self.deps.logger,
            'execution.record_silent_turn_failure',
            {
              sessionId,
              turnId: completedTurnId,
              ...(completedUserTurnId ? { userTurnId: completedUserTurnId } : {}),
            },
            async () =>
              await self.recordSilentTurnFailure({
                sessionId,
                sessionDoc,
                turnId: completedTurnId,
                ...(completedUserTurnId ? { userTurnId: completedUserTurnId } : {}),
              })
          )
        );
      } else if (completedUserTurnId) {
        yield* self.tryPromise(() =>
          traceAsync(
            self.deps.logger,
            'execution.set_dispatch_handled',
            {
              sessionId,
              turnId: completedTurnId,
              userTurnId: completedUserTurnId,
            },
            async () =>
              await self.settleDispatch(sessionId, sessionDoc, completedUserTurnId, 'handled')
          )
        );
      }

      yield* abortIfCancelled();

      yield* self
        .tryPromise(() =>
          traceAsync(
            self.deps.logger,
            'execution.process_message_queue',
            { sessionId, turnId: completedTurnId },
            async () => await self.deps.processMessageQueue(sessionId)
          )
        )
        .pipe(
          Effect.catch((error) =>
            Effect.sync(() => {
              self.deps.logger.error(
                `[${sessionId}] Failed to process message queue after chat completion: ${formatErrorMessage(error)}`
              );
            })
          )
        );
    });

    return {
      options: {
        sessionId,
        sessionDoc,
        ...(dispatchOptions?.inboxBatch ? { inboxBatch: dispatchOptions.inboxBatch } : {}),
        ...(session ? { session } : {}),
        userTurnId: executionUserTurnId,
        invocation: {
          sourceTurnId: userTurnId,
          requesterUserId: userId,
          inputConfig: acpSessionConfig,
          compactInputConfig,
          notificationAudience: dispatchOptions?.notificationAudience,
        },
        ...(dispatchOptions?.dispatchSource === 'inbox'
          ? { assistantEntryParentTurnId: userTurnId }
          : {}),
        ...(dispatchOptions?.goalControl ? { goalControl: dispatchOptions.goalControl } : {}),
        ...(dispatchOptions?.onTurnStarted ? { onTurnStarted: dispatchOptions.onTurnStarted } : {}),
        ...(dispatchOptions?.dispatchSource
          ? { dispatchSource: dispatchOptions.dispatchSource }
          : {}),
        unhandledErrorCode: turnErrorContext.code,
        describeUnhandledError: turnErrorContext.describe,
      },
      body: (ctx) =>
        Effect.gen(function* () {
          ctx.setUnhandledErrorContext(turnErrorContext);
          let scopedMeta: SessionMeta | undefined;
          const authorizedIds = yield* ctx.claimExecution(async () => {
            const meta = await sessionDoc.getMetaState();
            scopedMeta = meta;
            return self.encryptedExecutionScope({
              projects: [message.project, self.resolveProjectFromMeta(meta)],
              projectRuns: [meta?.projectRun],
              parentSessionId: meta?.parentSessionId,
              live: self.deps.sessionManager.getSession(sessionId),
            });
          });
          if (authorizedIds) authorized = { ids: authorizedIds, meta: scopedMeta };
          const botAccessMeta =
            scopedMeta ?? (yield* self.tryPromise(() => sessionDoc.getMetaState()));
          const botAccessFailure = yield* self
            .tryPromise(() =>
              assertBotSessionExecutionAccess(
                self.deps.workspaceDocument.repo,
                message.workspaceId,
                botAccessMeta,
                userId,
                {
                  cliType: acpSessionConfig.cliType ?? botAccessMeta?.cliType,
                  agentType: acpSessionConfig.agentType ?? botAccessMeta?.agentType,
                }
              )
            )
            .pipe(
              Effect.as<string | null>(null),
              Effect.catch((error) => Effect.succeed(formatErrorMessage(error)))
            );
          if (botAccessFailure) {
            self.deps.logger.warn(`[${sessionId}] ${botAccessFailure}`);
            return yield* self.recordKnownChatFailureAndHaltEffect({
              sessionId,
              sessionDoc,
              userTurnId: executionUserTurnId,
              reason: 'machine_access_denied',
              message: botAccessFailure,
            });
          }
          yield* self.tryPromise(() => self.acquireParentAdmission(ctx.runtime, sessionDoc));
          const memoryPressureResult = yield* self.tryPromise(() =>
            self.evictForTurnStart(sessionId)
          );
          if (memoryPressureResult.stillUnderPressure) {
            const failureMessage = self.formatMemoryPressureFailureMessage(memoryPressureResult);
            self.deps.logger.warn(`[${sessionId}] ${failureMessage}`);
            yield* self.recordKnownChatFailureAndHaltEffect({
              sessionId,
              sessionDoc,
              userTurnId: executionUserTurnId,
              reason: 'memory_pressure',
              message: failureMessage,
            });
          }
          if (incomingProjectBranch) {
            yield* self.tryPromise(() => sessionDoc.setBaseBranch(incomingProjectBranch));
          }
          yield* ctx.openAssistantEntry({
            analytics: turnAnalytics,
            unhandledErrorContext: turnErrorContext,
          });

          self.deps.setSessionActivePresencePhase(sessionId, 'initializing');
          // Publish initializing as soon as the turn owns the session, so live UI
          // shows Working from dispatch instead of only after setStatus(running)
          // once the ACP session is ready. Runs after the duplicate-dispatch guard
          // so it can never overwrite a running turn's status.
          yield* self.tryPromise(() => sessionDoc.setStatus(SessionStatusFactory.initializing()));

          let readySession = session;
          let initialRetirePlan: TurnHandoverPlan | undefined;
          // MCP servers are mounted at ACP startup. Replace between prompts so the
          // driving turn's selection takes effect without hot-loading a busy agent.
          const retireIfReconfigured = (mounted: ISession, refreshMeta = false) =>
            Effect.gen(function* () {
              const currentMeta =
                (!refreshMeta ? scopedMeta : undefined) ??
                (yield* self.tryPromise(() => sessionDoc.getMetaState()));
              const identityMismatch = shouldRetireMountedSessionForAgentIdentity({
                mountedIdentity: mounted.getAgentIdentity?.(),
                mountedAcpSessionId: mounted.acpSessionId,
                currentMeta,
                incomingConfig: acpSessionConfig,
              });
              const hasPendingHandover = Boolean(
                currentMeta?.pendingAgentSwitchHandover ||
                resolvePendingAgentSwitchHandover(currentMeta)
              );
              const mountedMemory = mounted.getMemoryBinding?.() ?? null;
              const effectiveMemory = yield* self.tryPromise(() =>
                self.readEffectiveSessionMemory(
                  message.workspaceId,
                  currentMeta,
                  acpSessionConfig.memory
                )
              );
              const memoryChanged =
                (mountedMemory?.providerId ?? null) !== (effectiveMemory?.providerId ?? null) ||
                (mountedMemory?.memoryId ?? null) !== (effectiveMemory?.memoryId ?? null);
              const nonIdentityReconfigure = Boolean(
                self.quarantinedSessions.has(mounted) ||
                self.deps.sessionManager.pluginToolMountExpired?.(mounted) ||
                memoryChanged ||
                (yield* self.tryPromise(() =>
                  self.hasMcpConfigurationChanged(mounted, acpSessionConfig, userId)
                ))
              );
              if (!identityMismatch && !hasPendingHandover && !nonIdentityReconfigure) {
                return { retired: false as const };
              }
              let candidatePlan: TurnHandoverPlan = { kind: 'none' };
              if (identityMismatch || hasPendingHandover) {
                if (
                  requiredNativeSessionId &&
                  isAgentIdentityDifferent({ base: currentMeta, candidate: acpSessionConfig })
                ) {
                  return yield* Effect.fail(new Error('AUTOMATION_NATIVE_SESSION_CHANGED'));
                }
                candidatePlan = yield* self.prepareSessionTurnHandover({
                  sessionId,
                  sessionDoc,
                  meta: currentMeta ?? undefined,
                  acpSessionConfig,
                  executionUserTurnId,
                  messageUserTurnId: message.userTurnId,
                  failureUserTurnId: executionUserTurnId,
                });
              }
              const needsRetire =
                identityMismatch || nonIdentityReconfigure || isActiveHandoverPlan(candidatePlan);
              if (!needsRetire) {
                return {
                  retired: false as const,
                  ...(candidatePlan.kind !== 'none' ? { reusablePlan: candidatePlan } : {}),
                };
              }
              if (
                !canRestorePreserveRequiredNativeSession({
                  meta: currentMeta,
                  handoverPlan: candidatePlan,
                })
              ) {
                return yield* Effect.fail(new Error('AUTOMATION_NATIVE_SESSION_CHANGED'));
              }
              yield* ctx.abortIfCancelled();
              yield* self.tryPromise(() =>
                self.deps.sessionManager.retireSessionForReconfiguration(mounted)
              );
              return {
                retired: true as const,
                ...(identityMismatch || hasPendingHandover
                  ? { precomputedPlan: candidatePlan }
                  : {}),
              };
            });
          if (readySession) {
            const retire = yield* retireIfReconfigured(readySession);
            if (retire.retired) {
              readySession = null;
              session = null;
              initialRetirePlan = retire.precomputedPlan;
            } else if (retire.reusablePlan) {
              handoverPlan = retire.reusablePlan;
            }
          }
          const isMountedSessionUnready = (candidate: ISession): boolean =>
            !candidate.agentClient?.isCreated() || !candidate.acpSessionId;
          if (readySession && isMountedSessionUnready(readySession)) {
            const pending = self.deps.sessionManager.getPendingSession(sessionId);
            if (pending) {
              self.deps.logger.debug(
                `[${sessionId}] Session is still initializing; waiting for readiness`
              );
              readySession = yield* ctx.trackPendingSession(pending).pipe(
                Effect.catch((error: unknown) =>
                  Effect.gen(function* () {
                    yield* ctx.abortIfCancelled();
                    const errMessage = formatErrorMessage(error);
                    const acpError = parseACPError(error);
                    // Pending-session startup historically owns the
                    // session/init_failed analytics bucket. Only auth-required
                    // needs a distinct reason so the UI can offer sign-in.
                    const mappedFailureReason = acpError
                      ? mapACPErrorToFailureReason(acpError)
                      : null;
                    const failureReason =
                      mappedFailureReason === 'acp_auth_required'
                        ? mappedFailureReason
                        : 'session_init_failed';
                    self.deps.logger.error(
                      `[${sessionId}] Session initialization failed while handling chat: ${errMessage}`
                    );
                    return yield* self.recordKnownChatFailureAndHaltEffect({
                      sessionId,
                      sessionDoc,
                      userTurnId: executionUserTurnId,
                      reason: failureReason,
                      message:
                        failureReason === 'acp_auth_required' && acpError
                          ? getACPErrorUserMessage(acpError)
                          : errMessage,
                    });
                  })
                )
              );
              session = readySession;
              yield* ctx.abortIfCancelled();
              const retire = yield* retireIfReconfigured(readySession, true);
              if (retire.retired) {
                readySession = null;
                session = null;
                initialRetirePlan = retire.precomputedPlan;
              } else if (retire.reusablePlan) {
                handoverPlan = retire.reusablePlan;
              }
            }
          }

          if (readySession && isMountedSessionUnready(readySession)) {
            const brokenSession = readySession;
            yield* ctx.abortIfCancelled();
            self.deps.logger.warn(
              `[${sessionId}] Mounted ACP session is not ready for chat; retiring broken session before restoring`
            );
            // Suppress agent-death lifecycle events while replacing the broken
            // runtime inside this turn so MessageHandler does not finalize the
            // continuing turn before the replacement agent starts.
            const retireBroken = self.deps.sessionManager.retireSessionForReconfiguration
              ? self
                  .tryPromise(() =>
                    self.deps.sessionManager.retireSessionForReconfiguration(brokenSession)
                  )
                  .pipe(
                    Effect.catch((error) => {
                      self.deps.sessionManager.detachSession?.(brokenSession);
                      return Effect.fail(error);
                    })
                  )
              : self.tryPromise(() => brokenSession.terminate(true));
            yield* self.ignoreWithWarning(
              sessionId,
              'Failed to retire broken session before restoring',
              retireBroken
            );
            readySession = null;
            session = null;
          }

          if (!readySession) {
            readySession = yield* restoreMissingSession(ctx, initialRetirePlan);
          } else {
            ctx.bindSession(readySession);
          }

          yield* ctx.abortIfCancelled();

          // After restoreMissingSession (always succeeds with ISession) or the else branch,
          // readySession is guaranteed non-null. TypeScript cannot narrow `let` through `yield*`,
          // so we assert here.
          const resolvedSession = readySession as ISession;

          if (isMountedSessionUnready(resolvedSession)) {
            yield* ctx.abortIfCancelled();
            yield* acpReplaySuppression.release;
            self.deps.logger.warn(
              `[${sessionId}] ACP session is not ready for chat; terminating broken session to allow recreation`
            );
            yield* self.ignoreWithWarning(
              sessionId,
              'Failed to terminate broken session',
              self.tryPromise(() => resolvedSession.terminate(true))
            );
            yield* self.recordKnownChatFailureAndHaltEffect({
              sessionId,
              sessionDoc,
              userTurnId: executionUserTurnId,
              reason: 'acp_not_ready',
              message: 'Agent session was not ready. Please try again.',
            });
          }

          yield* runReadySessionTurn(resolvedSession, ctx);
        }),
    };
  }

  async startSession(
    rawMessage: SessionCreateRequestValidated,
    dispatchOptions?: SessionDispatchOptions
  ): Promise<void> {
    if (this.machineIdentityRestoreSealed) return;
    const message = await this.withVerifiedRequester(rawMessage);
    if (this.machineIdentityRestoreSealed) return;
    const turn = await this.prepareStartSessionTurn(message, dispatchOptions);
    if (this.machineIdentityRestoreSealed) return;
    const userTurnId =
      typeof message.userTurnId === 'string' && message.userTurnId.trim()
        ? message.userTurnId.trim()
        : undefined;
    if (
      await this.markCancelledUserTurnBeforeOwner({
        sessionId: message.sessionId,
        sessionDoc: turn.options.sessionDoc,
        userTurnId,
      })
    ) {
      return;
    }
    await this.runVisibleSessionTurn(turn.options, turn.body);
  }

  private async prepareStartSessionTurn(
    message: SessionCreateRequestValidated,
    dispatchOptions?: SessionDispatchOptions,
    prepareOptions?: { sessionDoc?: SessionDocument }
  ): Promise<VisibleSessionTurnPlan> {
    const { sessionId, acpSessionConfig, workspaceId, env } = message;
    const userTurnId =
      typeof message.userTurnId === 'string' && message.userTurnId.trim()
        ? message.userTurnId.trim()
        : undefined;
    let project = message.project;
    const workdir =
      project?.kind === 'local'
        ? ((await this.resolveLocalProjectWorkdirForTurn(project.localProjectId)) ?? undefined)
        : undefined;
    this.deps.logger.info(`Session create received: ${sessionId}`);

    const agentConfig = acpSessionConfig;
    const promptText = agentConfig.prompt ?? '';
    const promptBytes = Buffer.byteLength(promptText, 'utf8');
    const promptPreview = promptText.length > 200 ? `${promptText.slice(0, 200)}…` : promptText;
    const sessionDoc =
      prepareOptions?.sessionDoc ??
      (await this.deps.workspaceDocument.getOrCreateSessionDoc(sessionId));

    const existingMeta = await sessionDoc.getMetaState();
    // A persisted ACP session id proves that this direct local Session has run
    // before. It can later be re-initialized when that ACP session is no longer
    // resumable. Its stored branch was only a snapshot from the original
    // creation, so checking it out here would rewrite the user's current
    // workspace (and fails when it has local changes). New sessions write their
    // project metadata before dispatch but do not yet have an ACP session id,
    // so they must retain an explicitly requested branch. Worktree sessions
    // still keep their explicit base branch semantics.
    const hasPriorAcpSession = Boolean(existingMeta?.acpSessionId?.trim());
    if (
      project?.kind === 'local' &&
      project.useWorktree !== true &&
      existingMeta?.project?.kind === 'local' &&
      hasPriorAcpSession
    ) {
      const { branch: _legacyBranch, newBranch: _legacyNewBranch, ...directProject } = project;
      project = directProject;
    }
    const githubRepoFullName = resolveProjectGitHubRepo(project);
    const shouldPrepareWorktree =
      (project?.kind === 'github' && !!githubRepoFullName) ||
      project?.kind === 'gitlab' ||
      (project?.kind === 'local' && project.useWorktree === true);
    // Shared child workspaces and restored ACP sessions retain their branch identity.
    const newWorktree =
      shouldPrepareWorktree &&
      !message.parentSessionId &&
      !hasPriorAcpSession &&
      !acpSessionConfig.resume;
    let branch = project?.branch?.trim() || undefined;
    const requestedNewBranch =
      !message.parentSessionId && !hasPriorAcpSession && !acpSessionConfig.resume
        ? project?.newBranch?.trim() || undefined
        : undefined;
    const fromFeedbackPostId =
      message.meta?.fromFeedbackPostId?.trim() ||
      existingMeta?.fromFeedbackPostId?.trim() ||
      undefined;

    const configForLog = {
      sessionId,
      workspaceId,
      machineId: message.machineId,
      promptConfig: {
        cliType: agentConfig.cliType,
        agentType: agentConfig.agentType,
        promptBytes,
        promptPreview,
        modeId: agentConfig.modeId,
        modelId: agentConfig.modelId,
        resume: agentConfig.resume,
      },
      env: summarizeEnvForLog(env),
      githubRepo: githubRepoFullName,
      branch,
      ...(requestedNewBranch ? { newBranch: requestedNewBranch } : {}),
      project,
      projectRun: existingMeta?.projectRun ?? message.projectRun,
      worktreeSetup: message.worktreeSetup,
      worktreeCleanup: message.worktreeCleanup,
      fromFeedbackPostId,
    };
    this.deps.logger.debug(`[${sessionId}] session/create summary`, configForLog);
    await assertBotSessionExecutionAccess(
      this.deps.workspaceDocument.repo,
      workspaceId,
      existingMeta,
      message.userId,
      {
        cliType: acpSessionConfig.cliType,
        agentType: acpSessionConfig.agentType,
      }
    );
    const createIsCollabRequest = readSessionBotContextKind(existingMeta) === 'collab_request';
    const createBotBootstrap = await resolveBotSessionBootstrap(
      this.deps.workspaceDocument.repo,
      workspaceId,
      existingMeta,
      {
        readMemoryBootstrap: this.deps.readMemoryBootstrap,
        listConnectedChannels: this.deps.listBotConnectedChannels,
        requesterUserId: message.userId,
        explicitMemory: acpSessionConfig.memory,
      }
    );
    const createAgentConfigId = acpSessionConfig.agentConfigId ?? existingMeta?.agentConfigId;
    const createMemory = resolveEffectiveTurnMemoryBinding({
      isBot: isBotSession(existingMeta),
      isCollabRequest: createIsCollabRequest,
      explicitMemory: acpSessionConfig.memory,
      defaultMemory: createBotBootstrap.defaultMemory,
    });
    const sessionConfig: SessionConfig = {
      sessionId,
      workspaceId,
      systemPrompt: createBotBootstrap.systemPrompt,
      exposeBotTools: createBotBootstrap.exposeBotTools,
      agentCliType: acpSessionConfig.cliType,
      agentType: acpSessionConfig.agentType,
      modelId: acpSessionConfig.modelId,
      configOptionValues: acpSessionConfig.configOptionValues,
      memory: createMemory,
      mcpServerIds: createIsCollabRequest
        ? []
        : (acpSessionConfig.mcpServerIds ?? [...createBotBootstrap.defaultMcpServerIds]),
      agentConfigId: createAgentConfigId,
      customAcp: acpSessionConfig.customAcp,
      runtimeOverrides: acpSessionConfig.runtimeOverrides,
      magpieGatewayUrl: acpSessionConfig.magpieGatewayUrl,
      requesterUserId: message.userId,
      machineId: this.deps.machineId,
      assumeDocExisting: true,
      env,
      githubRepo: githubRepoFullName,
      branch,
      ...(requestedNewBranch ? { newBranch: requestedNewBranch } : {}),
      project,
      projectRun: existingMeta?.projectRun ?? message.projectRun,
      worktreeSetup: message.worktreeSetup,
      worktreeCleanup: message.worktreeCleanup,
      workdir,
      parentSessionId: message.parentSessionId,
      userName: message.userName,
      userEmail: message.userEmail,
    };

    // Fold the dispatch-start meta fields into the status transition so the
    // latency-critical create path performs one doc-meta upsert instead of five
    // sequential ones.
    const dispatchStartPatch: Partial<SessionMeta> = {};
    if (!existingMeta?.projectRun && message.projectRun) {
      // The creation snapshot cannot claim daemon-observed branches or status.
      const initialRun = structuredClone(message.projectRun);
      for (const member of Object.values(initialRun.members)) {
        delete member.branch;
        delete member.repoFullName;
        delete member.dirty;
        delete member.unpushed;
        delete member.diff;
      }
      sessionConfig.projectRun = initialRun;
      dispatchStartPatch.projectRun = initialRun;
    }
    if (project) {
      dispatchStartPatch.project = project;
    }
    if (userTurnId) {
      dispatchStartPatch.latestUserMsgId = userTurnId;
    }
    if (branch && project?.kind !== 'local') {
      dispatchStartPatch.baseBranch = branch;
    }
    if (fromFeedbackPostId && existingMeta?.fromFeedbackPostId !== fromFeedbackPostId) {
      dispatchStartPatch.fromFeedbackPostId = fromFeedbackPostId;
    }

    const self = this;
    const turnErrorContext: VisibleSessionTurnUnhandledErrorContext = {
      code: 'session_create_failed',
      describe: (error) => `[${sessionId}] Failed to create session: ${formatErrorMessage(error)}`,
      onUnhandledError: async () => {
        await self.deps.sessionManager.setSessionError(sessionId, 'execution_error');
      },
    };
    const turnAnalytics: VisibleSessionTurnAnalytics = {
      dispatchMode: 'start',
      inputBlockCount: resolveSessionExecutionInputBlocks(agentConfig).length,
      ...(agentConfig.cliType ? { cliType: agentConfig.cliType } : {}),
      ...(agentConfig.agentType ? { agentType: agentConfig.agentType } : {}),
      ...(dispatchOptions?.dispatchSource
        ? { dispatchSource: dispatchOptions.dispatchSource }
        : {}),
    };
    return {
      options: {
        sessionId,
        sessionDoc,
        userTurnId,
        ...(userTurnId
          ? {
              invocation: {
                sourceTurnId: userTurnId,
                requesterUserId: message.userId,
                inputConfig: acpSessionConfig,
              },
            }
          : {}),
        ...(dispatchOptions?.dispatchSource
          ? { dispatchSource: dispatchOptions.dispatchSource }
          : {}),
        unhandledErrorCode: turnErrorContext.code,
        describeUnhandledError: turnErrorContext.describe,
        ...(turnErrorContext.onUnhandledError
          ? { onUnhandledError: turnErrorContext.onUnhandledError }
          : {}),
      },
      body: ({
        turnId,
        runtime,
        setUnhandledErrorContext,
        bindSession,
        trackPendingSession,
        abortIfCancelled,
        openAssistantEntry,
        prompt,
        claimExecution,
      }) =>
        Effect.gen(function* () {
          setUnhandledErrorContext(turnErrorContext);
          const scopeInputs = () => ({
            projects: [
              project,
              existingMeta ? self.resolveProjectFromMeta(existingMeta) : undefined,
            ],
            projectRuns: [sessionConfig.projectRun, existingMeta?.projectRun, message.projectRun],
            parentSessionId: message.parentSessionId ?? existingMeta?.parentSessionId,
            live: self.deps.sessionManager.getSession(sessionId),
          });
          const authorizedIds = yield* claimExecution(() =>
            self.encryptedExecutionScope(scopeInputs())
          );
          yield* self.tryPromise(() => self.acquireParentAdmission(runtime, sessionDoc));
          const memoryPressureResult = yield* self.tryPromise(() =>
            self.evictForTurnStart(sessionId)
          );
          if (memoryPressureResult.stillUnderPressure) {
            const failureMessage = self.formatMemoryPressureFailureMessage(memoryPressureResult);
            self.deps.logger.warn(`[${sessionId}] ${failureMessage}`);
            return yield* self.recordKnownChatFailureAndHaltEffect({
              sessionId,
              sessionDoc,
              userTurnId,
              reason: 'memory_pressure',
              message: failureMessage,
            });
          }
          yield* self.tryPromise(async () => {
            await sessionDoc.setStatus(SessionStatusFactory.initializing(), dispatchStartPatch);
          });
          yield* openAssistantEntry({
            analytics: turnAnalytics,
            unhandledErrorContext: turnErrorContext,
          });

          const latestMeta =
            (yield* self.tryPromise(() => sessionDoc.getMetaState())) ?? existingMeta;
          const postClaimHasPriorAcpSession = Boolean(latestMeta?.acpSessionId?.trim());
          const handoverPlan = yield* self.prepareSessionTurnHandover({
            sessionId,
            sessionDoc,
            meta: latestMeta,
            acpSessionConfig,
            executionUserTurnId: userTurnId,
            messageUserTurnId: userTurnId,
            failureUserTurnId: userTurnId,
          });
          if (handoverPlan.kind === 'switch') {
            applySwitchLaunchOverlay(sessionConfig, handoverPlan.launchOverlay, {
              customAcp: acpSessionConfig.customAcp,
              runtimeOverrides: acpSessionConfig.runtimeOverrides,
              magpieGatewayUrl: acpSessionConfig.magpieGatewayUrl,
            });
          }

          yield* abortIfCancelled();
          const replayPromptResult: ReplayPromptResult | undefined = isActiveHandoverPlan(
            handoverPlan
          )
            ? (handoverPlan.replay ?? undefined)
            : yield* self.tryPromise(() =>
                self.buildCreateHistoryReplay({
                  sessionId,
                  sessionDoc,
                  userTurnId,
                  meta: latestMeta,
                })
              );
          yield* abortIfCancelled();
          if (project?.kind === 'local') {
            if (!workdir) {
              yield* Effect.fail(
                new Error(`Local project not found in workspace: ${project.localProjectId}`)
              );
              return undefined;
            }
            if (branch || (requestedNewBranch && project.useWorktree !== true)) {
              const requestedBranch = branch;
              const preparedBranch = yield* self.tryPromise(() =>
                self.prepareLocalProjectBranch({
                  project,
                  workdir,
                  branch: requestedBranch,
                  newBranch: requestedNewBranch,
                  onBaseRefResolved: async (baseRef) => {
                    // Worktree creation records the start ref it actually used; a retried
                    // start must not reset it to the selection.
                    if (project.useWorktree === true && existingMeta?.baseBranch?.trim()) return;
                    await self.upsertSessionMeta(sessionId, { baseBranch: baseRef });
                    await self.deps.workspaceDocument.persistPendingChanges(
                      'session-local-base-ref'
                    );
                  },
                })
              );
              branch = preparedBranch.executionBranch;
              sessionConfig.branch = branch;
            }
          }
          if (shouldPrepareWorktree) {
            self.deps.setSessionActivePresencePhase(sessionId, 'git-clone');
            yield* self.tryPromise(() =>
              sessionDoc.setStatus(SessionStatusFactory.initializing('git-clone'))
            );
          }

          const startPromptBlocksBuild = async (session: ISession) => {
            let branchToRename: string | undefined;
            if (newWorktree) {
              try {
                // Setup may have changed the checkout, including on prepared adoption.
                const currentBranch = (
                  await session.exec(
                    'git',
                    ['branch', '--show-current'],
                    session.getWorkdir(),
                    false
                  )
                ).trim();
                if (isAllocatedSessionBranchName(currentBranch, sessionId)) {
                  branchToRename = currentBranch;
                }
              } catch (error) {
                self.deps.logger.debug(
                  `[${sessionId}] Skipping branch naming after Git probe failure: ${formatErrorMessage(error)}`
                );
              }
            }
            const projectRun =
              !postClaimHasPriorAcpSession && !message.parentSessionId
                ? (await sessionDoc.getMetaState())?.projectRun
                : undefined;
            const projectFileRoots = projectRun
              ? await resolveProjectFileRoots(
                  session.getWorkdir(),
                  projectRun,
                  self.deps.machineId,
                  (id) => self.deps.sessionManager.resolveLocalProjectRootPath(id)
                )
              : undefined;
            // A file stat, not a git process: `.git` is a directory in a clone and a file in
            // a worktree. Failure only omits the PR-link sentence.
            const gitRepository =
              project?.kind === 'github' ||
              project?.kind === 'gitlab' ||
              (await stat(joinPath(session.getWorkdir(), '.git')).then(
                () => true,
                () => false
              ));
            const sessionInputBlocks = resolveSessionExecutionInputBlocks({
              ...agentConfig,
              prompt: buildPrompt(
                agentConfig.prompt,
                project,
                agentConfig.issuePRMentions,
                fromFeedbackPostId,
                {
                  branchToRename,
                  projectRun,
                  projectFileRoots,
                  gitRepository,
                  // The same fact that puts the shim on PATH: managed broker credentials.
                  managedGhShim: session.getGitHubCredentials().mode === 'managed',
                  firstAcpTurn: !postClaimHasPriorAcpSession,
                  cloudMachine: Boolean(self.deps.tonboHold?.isEnabled),
                }
              ),
            });
            const authoredAgentInputBlocks = normalizeSessionInputBlocks(
              agentConfig.inputBlocks,
              ''
            );
            return traceAsync(
              self.deps.logger,
              'execution.build_acp_prompt_blocks',
              { sessionId, turnId, inputBlocks: sessionInputBlocks.length },
              async () =>
                await self.deps.buildAcpPromptBlocks({
                  requesterUserId: message.userId,
                  workspaceId,
                  sessionId,
                  userTurnId,
                  inputBlocks: sessionInputBlocks,
                  authoredInputBlocks: authoredAgentInputBlocks,
                  replayPromptText:
                    replayPromptResult && replayPromptResult.stats.messagesIncluded > 0
                      ? replayPromptResult.promptText
                      : undefined,
                })
            );
          };

          // An abandoned startup may report after its successor has begun.
          // Capture the exact Turn owner, not a session-id lookup at callback time.
          sessionConfig.onPresencePhase = (phase, detail) => {
            if (
              self.turnControl.get(sessionId)?.data === runtime &&
              !runtime.initializationStalled &&
              !runtime.cancelRequested
            )
              self.deps.setSessionActivePresencePhase(sessionId, phase, detail);
          };
          sessionConfig.onStartStage = (stage) => {
            if (self.turnControl.get(sessionId)?.data === runtime) runtime.startStage = stage;
          };
          sessionConfig.worktreeScriptHistoryInsertBeforeEntryId = turnId;
          // Parent metadata may change after authorization; recheck before any process starts.
          if (authorizedIds) {
            const allowed = authorizedIds;
            yield* self.tryPromise(() => self.assertEncryptedScopeWithin(allowed, scopeInputs()));
            sessionConfig.authorizeExecutionInputs = self.encryptedInputGuard(allowed);
          }
          // Session creation enriches its config with the acquired credential environment;
          // `openSessionWithRecovery` clones `sessionConfig` before every attempt.
          const deferStartHandoverPersistence = isActiveHandoverPlan(handoverPlan);
          let session = (yield* self.openSessionWithRecovery({
            sessionId,
            runtime,
            config: sessionConfig,
            createOptions: deferStartHandoverPersistence
              ? { deferAcpSessionIdPersistence: true }
              : undefined,
            retryTransientErrors: true,
            retryDegradedStartup: true,
            publishCapabilities: true,
            trackPendingSession,
            bindSession,
            abortIfCancelled,
          })).session;
          // Use the live initialize result, including on the first uncached launch.
          if (
            !acpOwnsSessionTitleGeneration(
              sessionConfig.agentCliType,
              sessionConfig.agentType,
              sessionConfig.runtimeOverrides,
              session.getAcpCapabilities?.()?.sessionTitle
            )
          ) {
            void self.deps.maybeGenerateAndStoreSessionTitle(
              sessionId,
              sessionConfig.agentCliType,
              sessionConfig.agentType,
              // Name the user's task, not the composed Config/Role execution prompt.
              resolveSessionAuthoredText(agentConfig),
              sessionConfig.env,
              sessionConfig.customAcp,
              sessionConfig.runtimeOverrides
            );
          }
          // First-turn attachments are materialized under the session workspace.
          // Start this as soon as createSession has registered the workspace, but
          // do not start it earlier or attachments fall back to "unavailable".
          const promptBlocksPromise = startPromptBlocksBuild(session);
          void promptBlocksPromise.catch(() => undefined);

          self.deps.setSessionActivePresencePhase(sessionId, 'thinking');
          yield* self.tryPromise(() => sessionDoc.setStatus(SessionStatusFactory.running()));
          self.scheduleLiveActivitySummarySync(sessionConfig.requesterUserId, {
            sessionId,
            triggerReason: 'session_create',
            status: 'running',
          });
          // Register with the ACP idle timer so the process is recycled after inactivity.
          // continueSession() does this at its top, but startSession creates the process
          // independently and would otherwise be invisible to the idle timer.
          self.deps.touchSession(sessionId);
          self.deps.logger.debug(
            `[${sessionId}] session ready (workdir=${session.getWorkdir()} acpSessionId=${session.acpSessionId ?? 'null'})`
          );
          const configurePrompt = (target: ISession) => {
            const targetAgentConfigId =
              handoverPlan.kind === 'switch'
                ? (handoverPlan.targetAgentConfigId ?? null)
                : undefined;
            return self.tryPromise((signal) =>
              traceAsync(
                self.deps.logger,
                'execution.apply_acp_mode_model',
                { sessionId, turnId },
                async () => {
                  await self.deps.applyAcpModeAndModel(
                    target,
                    {
                      ...agentConfig,
                      configOptionValues: agentConfig.configOptionValues,
                    },
                    {
                      sessionDoc,
                      basedOnUserTurnId: userTurnId,
                      ...(targetAgentConfigId !== undefined
                        ? { agentConfigId: targetAgentConfigId }
                        : {}),
                      signal,
                    }
                  );
                }
              )
            );
          };

          yield* configurePrompt(session);

          yield* abortIfCancelled();

          runtime.project = project;

          yield* abortIfCancelled();

          yield* openAssistantEntry();

          let promptBlocks = yield* self.tryPromise(() => promptBlocksPromise);
          const validation = yield* self.tryPromise(() =>
            self.deps.sessionManager.validateSessionCredentials(
              session,
              sessionConfig.requesterUserId,
              'replace-before-prompt'
            )
          );
          if (validation === 'retired') {
            runtime.session = undefined;
            yield* abortIfCancelled();
            if (authorizedIds) {
              yield* self.tryPromise(() =>
                self.assertEncryptedScopeWithin(authorizedIds, scopeInputs())
              );
            }
            session = (yield* self.openSessionWithRecovery({
              sessionId,
              runtime,
              config: { ...sessionConfig, resume: true },
              createOptions: deferStartHandoverPersistence
                ? { deferAcpSessionIdPersistence: true }
                : undefined,
              retryTransientErrors: false,
              retryDegradedStartup: false,
              publishCapabilities: true,
              trackPendingSession,
              bindSession,
              abortIfCancelled,
            })).session;
            yield* configurePrompt(session);
            promptBlocks = yield* self.tryPromise(() => startPromptBlocksBuild(session));
            yield* self.tryPromise(() =>
              self.deps.sessionManager.validateSessionCredentials(
                session,
                sessionConfig.requesterUserId
              )
            );
          }
          yield* abortIfCancelled();

          yield* self.runHandoverPrompt({
            sessionId,
            sessionDoc,
            plan: handoverPlan,
            acpSessionId: session.acpSessionId,
            promptState: {
              hasPromptStarted: () => runtime.promptStarted === true,
              getSubmissionOutcome: () => runtime.submissionOutcome,
            },
            runPrompt: prompt(promptBlocks),
          });

          const completedTurnId = runtime.turnId;
          const completedUserTurnId = runtime.userTurnId ?? userTurnId;
          const completedRequesterUserId =
            runtime.invocation?.requesterUserId ?? sessionConfig.requesterUserId;
          // Read before finalization clears the turn's ACP update state.
          const producedOutput = yield* self.tryPromise(() =>
            self.turnProducedVisibleOutput(sessionId, completedTurnId)
          );

          yield* self.tryPromise(() =>
            traceAsync(
              self.deps.logger,
              'execution.mark_prompt_completed',
              { sessionId, turnId: completedTurnId },
              async () =>
                await self.markPromptWorkingEnded(sessionId, sessionDoc, completedUserTurnId)
            )
          );

          yield* abortIfCancelled();

          yield* runtime.handle.setPhase('finalizing');
          yield* self.tryPromise((signal) =>
            traceAsync(
              self.deps.logger,
              'execution.finalize_turn',
              { sessionId, turnId: completedTurnId },
              async () =>
                await self.finalizeTurn({
                  userTurnId: completedUserTurnId,
                  stopReason: runtime.pluginStopReason,
                  sessionId,
                  session,
                  sessionDoc,
                  turnId: completedTurnId,
                  project,
                  producedOutput,
                  isTurnCancelled: () => runtime.cancelRequested,
                  abortSignal: signal,
                })
            )
          );
          runtime.finalizeCompleted = true;

          yield* abortIfCancelled();

          const agentCancelledWithoutStop =
            runtime.pluginStopReason === 'cancelled' && !runtime.cancelRequested;
          if (agentCancelledWithoutStop) {
            yield* self.tryPromise(() =>
              self.recordTurnCancelledByAgent(sessionId, completedTurnId)
            );
            if (completedUserTurnId) {
              yield* self.tryPromise(() =>
                self.markDispatchCancelled(sessionId, sessionDoc, completedUserTurnId)
              );
            }
          } else if (!producedOutput) {
            runtime.promptFailed = true;
            yield* self.tryPromise(() =>
              traceAsync(
                self.deps.logger,
                'execution.record_silent_turn_failure',
                {
                  sessionId,
                  turnId: completedTurnId,
                  ...(completedUserTurnId ? { userTurnId: completedUserTurnId } : {}),
                },
                async () =>
                  await self.recordSilentTurnFailure({
                    sessionId,
                    sessionDoc,
                    turnId: completedTurnId,
                    ...(completedUserTurnId ? { userTurnId: completedUserTurnId } : {}),
                  })
              )
            );
          } else if (completedUserTurnId) {
            yield* self.tryPromise(() =>
              traceAsync(
                self.deps.logger,
                'execution.set_dispatch_handled',
                {
                  sessionId,
                  turnId: completedTurnId,
                  userTurnId: completedUserTurnId,
                },
                async () =>
                  await self.settleDispatch(sessionId, sessionDoc, completedUserTurnId, 'handled')
              )
            );
          }

          yield* abortIfCancelled();

          yield* self.tryPromise(() =>
            traceAsync(
              self.deps.logger,
              'execution.process_message_queue',
              { sessionId, turnId: completedTurnId },
              async () => await self.deps.processMessageQueue(sessionId)
            )
          );
          return undefined;
        }),
    };
  }

  /** Metadata stop barriers also cover descendants created after the UI snapshot. */
  async reconcileCollaborationStops(): Promise<void> {
    for (const sessionId of [...this.releasedTurnBySession.keys()]) {
      if (await isSessionCollaborationStopped(this.deps.workspaceDocument.repo, sessionId))
        this.releasedTurnBySession.delete(sessionId);
    }
    for (const handle of this.turnControl.values()) {
      const { sessionId } = handle;
      if (await isSessionCollaborationStopped(this.deps.workspaceDocument.repo, sessionId)) {
        await this.cancelSession(
          {
            type: 'session/cancel',
            sessionId,
            turnId: handle.turnId,
            machineId: this.deps.machineId,
            workspaceId: this.deps.workspaceId,
          },
          { pendingInput: 'preserve', prePromptSession: 'discard', pauseInbox: false }
        );
      }
    }
  }

  private async mirrorQueuePause(sessionId: SessionId, onlyCanceled = false): Promise<void> {
    // Never join a document to update display markers. The Inbox receipt
    // prevents dispatch until the watcher can restore missing markers.
    const doc = this.deps.workspaceDocument.sessions?.get(sessionId);
    if (doc)
      await pauseQueuedDrafts(
        doc,
        onlyCanceled ? (id) => this.isInboxInputCanceled(sessionId, id) : undefined
      );
  }

  private liveTurnId(sessionId: SessionId): string | undefined {
    return this.turnControl.get(sessionId)?.turnId;
  }

  /**
   * Ends the last assistant turn when no execution on this daemon owns it, so it
   * cannot keep the session busy. With `requireSettledUserTurn`, a `processing`
   * input is left alone: it still owes its crash-recovery run on the same entry.
   */
  async closeDeadAssistantTurn(
    sessionId: SessionId,
    options: {
      turnId?: string;
      requireSettledUserTurn: boolean;
      stoppedRelease?: { executionId: string; cancelId?: string };
    }
  ): Promise<boolean | 'busy'> {
    if (this.liveTurnId(sessionId) != null) return false;
    // The lease excludes turn starts; ownership is rechecked after the read.
    if (this.hasPendingTurnHistory(sessionId)) {
      const doc = await this.deps.workspaceDocument.getOrCreateSessionDoc(sessionId);
      await this.repairTurnHistory(sessionId, doc);
      if (
        this.liveTurnId(sessionId) != null ||
        this.operationInbox
          ?.pendingTurns(sessionId)
          .some((decision) => !options.turnId || decision.assistantId === options.turnId)
      )
        return false;
    }
    const releaseConflict = this.tryAcquireSessionRewriteConflictLease(sessionId);
    if (!releaseConflict) return 'busy';
    try {
      const sessionDoc = await this.deps.workspaceDocument.getOrCreateSessionDoc(sessionId);
      const backend = await createSessionBackend(sessionDoc);
      const rawRows = backend.history.readLatestDirectoryPage
        ? (await backend.history.readLatestDirectoryPage(DEAD_TURN_SCAN_ROWS)).rows
        : await (async () => {
            const count = await backend.readHistoryCount();
            return backend.readHistoryDirectory(Math.max(0, count - DEAD_TURN_SCAN_ROWS), count);
          })();
      const rows = rawRows.flatMap((row) => (row.scalars ? [row.scalars] : []));
      const turnId = resolveActiveAssistantTurnId(rows);
      if (
        turnId === undefined ||
        (options.turnId !== undefined && options.turnId !== turnId) ||
        this.liveTurnId(sessionId) != null
      ) {
        return false;
      }
      const userTurnId = findLastHistoryEntry(rows, turnId)?.userTurnId;
      const user = userTurnId ? findLastHistoryEntry(rows, userTurnId) : undefined;
      const retained =
        user?.role === 'user' && isTerminalInputStatus(user.status) ? user.status : undefined;
      if (options.requireSettledUserTurn && !retained) return false;

      this.deps.logger.debug(`[${sessionId}] Closing assistant turn ${turnId}: no runtime owns it`);
      this.deps.clearSessionActivePresence(sessionId);
      // Settle the input before the entry turns terminal, as an ordinary Stop does.
      // Pointers move only when they still name this input, never a newer one.
      // A previous Stop may have committed only the input. Retire its own
      // claim on every retry, even when no further user write is necessary.
      const inbox = this.operationInbox;
      if (
        userTurnId &&
        options.stoppedRelease &&
        inbox &&
        backend.turnSettlement &&
        (await sessionDoc.getMetaState())?.processingUserMsgId === userTurnId
      ) {
        const decision = inbox.retainReleasedStop(
          {
            sessionId,
            executionId: options.stoppedRelease.executionId,
            inputId: userTurnId,
            assistantId: turnId,
            generation: backend.turnSettlement.generation,
          },
          options.stoppedRelease.cancelId
        );
        if (!decision) return 'busy';
        const progress = await this.applyTurnDecisions(sessionId, sessionDoc, inbox, [decision]);
        if (progress === 'retry') return 'busy';
        if (progress !== 'repaired') return false;
        this.deps.turnFinalization.onRecoveredTurnFinished?.(
          sessionId,
          sessionDoc,
          backend,
          turnId,
          decision.endedAt,
          !retained || retained === 'canceled' ? 'cancelled' : 'unknown'
        );
        return true;
      }
      let verdict = retained;
      if (userTurnId) {
        verdict ??= (
          await this.setTerminalUserTurnStatus(sessionId, sessionDoc, userTurnId, 'canceled')
        )?.status;
        if (!verdict) return false;
        await this.retireInactiveInput(sessionId, userTurnId, verdict);
      }
      const cancelled = verdict === 'canceled';
      const endedAt = getServerNow();
      const persisted = await backend.applyHistoryAction({
        kind: 'finish-assistant',
        turnId,
        endedAt,
        force: true,
      });
      if (persisted.matched)
        this.deps.turnFinalization.onRecoveredTurnFinished?.(
          sessionId,
          sessionDoc,
          backend,
          turnId,
          endedAt,
          cancelled ? 'cancelled' : 'unknown'
        );
      await setTurnIdle(sessionDoc, userTurnId);
      return true;
    } finally {
      releaseConflict();
    }
  }

  async cancelSession(
    message: SessionCancelRequestValidated,
    options: {
      pendingInput?: PendingInputCancellationPolicy;
      prePromptSession?: 'discard' | 'keep';
      pauseInbox?: boolean;
    } = {}
  ): Promise<{
    success: boolean;
    error?: string;
    stale?: true;
  }> {
    const { sessionId, turnId } = message;
    const pendingInput = options.pendingInput ?? 'preserve';
    const prePromptSession = options.prePromptSession ?? 'discard';
    const shouldPauseLegacyDrafts = options.pauseInbox !== false && message.pauseInbox !== false;
    const interrupt = message.pauseInbox === false && !message.subagentTaskId;
    // Legacy clients cannot send trusted human receipts to resume a persistent pause.
    // Their Stop still cancels this execution, without opting into Inbox pause.
    const pauseInbox =
      shouldPauseLegacyDrafts &&
      (options.pauseInbox === true || message.pauseInbox === true || Boolean(message.cancelId));

    const self = this;
    return await Effect.runPromise(
      cancelTurnWorkflow(
        this.turnControl,
        {
          sessionId,
          turnId,
          ...(message.subagentTaskId ? { subagentTaskId: message.subagentTaskId } : {}),
          reason: { _tag: 'UserStop', pendingInput, prePromptSession },
        },
        {
          cancelSubagent: (_handle, subagentTaskId) =>
            Effect.gen(function* () {
              const client = self.deps.sessionManager.getSession(sessionId)?.agentClient;
              if (!client?.isCreated()) {
                return { success: false as const, error: 'The agent is no longer connected.' };
              }
              return yield* self
                .tryPromise(() => client.cancelSubagent(subagentTaskId))
                .pipe(
                  Effect.as({ success: true as const }),
                  Effect.catch((error) =>
                    Effect.succeed({
                      success: false as const,
                      error: error instanceof Error ? error.message : String(error),
                    })
                  )
                );
            }),
          onStopRequested: (targetSessionId, targetTurnId) =>
            Effect.sync(() => {
              // Unlike a session-wide Stop, an interrupt may arrive after a successor finishes.
              const onlyTurn = shouldPauseLegacyDrafts ? undefined : targetTurnId;
              if (
                onlyTurn === undefined ||
                this.releasedTurnBySession.get(targetSessionId)?.turnId === onlyTurn
              ) {
                this.releasedTurnBySession.delete(targetSessionId);
              }
              this.withdrawNativeWorkCompletion(targetSessionId, onlyTurn);
              this.deps.logger.info(`Session stop requested: ${targetSessionId}`);
              this.deps.logger.debug(
                `[${targetSessionId}] Received stop request for turn ${targetTurnId}`
              );
            }),
          prepareActiveStop: (handle, targetTurnId) =>
            this.tryPromise(async (): Promise<ActiveStopPreparation<TurnRuntimeState>> => {
              const stoppedRuntime = handle.data;
              // Legacy and degraded hosts still retain ordinary queued drafts on Stop.
              // Interrupt-and-send and Edit & Resend opt out explicitly.
              if ((!this.operationInbox || !pauseInbox) && shouldPauseLegacyDrafts) {
                await this.mirrorQueuePause(sessionId);
              }
              if (this.operationInbox && stoppedRuntime.invocation?.requesterUserId && pauseInbox) {
                const scope = {
                  workspaceId: this.deps.workspaceId,
                  sessionId,
                  userId: stoppedRuntime.invocation.requesterUserId,
                };
                try {
                  const paused = await this.operationInbox.pause(
                    scope,
                    stoppedRuntime.inboxOwner?.id ?? targetTurnId,
                    () => {
                      // The exact handle captured the target. Sample its
                      // requester under admission after any committed Steer.
                      const owner = stoppedRuntime.inboxOwner;
                      if (owner?.input) scope.userId = owner.input.userId;
                      return this.stopInputs(
                        stoppedRuntime.sessionDoc,
                        owner ? undefined : targetTurnId,
                        stoppedRuntime.settlement?.port
                      );
                    },
                    message.cancelId
                  );
                  if (!paused) {
                    if (!stoppedRuntime.inboxOwner && this.turnControl.get(sessionId) === handle)
                      return {
                        _tag: 'FailSafeAbort',
                        error: 'Stop could not be saved before execution registration.',
                      };
                    return { _tag: 'Reject', error: 'Execution changed before Stop.' };
                  }
                  void this.ownBookkeeping(sessionId, this.mirrorQueuePause(sessionId, true));
                  const successor = this.turnControl.get(sessionId);
                  if (
                    successor &&
                    successor !== handle &&
                    successor.data.inboxOwner?.input?.inputId ===
                      `inbox:${stoppedRuntime.inboxOwner?.id ?? targetTurnId}`
                  ) {
                    return {
                      _tag: 'RedirectToSuccessor',
                      successor,
                      turnId: successor.turnId,
                    };
                  }
                  return { _tag: 'ExecutionStopCommitted' };
                } catch (error) {
                  return {
                    _tag: 'FailSafeAbort',
                    error: `Stop could not be saved: ${formatErrorMessage(error)}`,
                  };
                }
              }
              if (this.operationInbox && stoppedRuntime.inboxOwner?.input && !pauseInbox) {
                const cancelled = await this.operationInbox.cancelExecution(
                  stoppedRuntime.inboxOwner.input,
                  stoppedRuntime.inboxOwner.id ?? targetTurnId,
                  shouldPauseLegacyDrafts ? 'user_stop' : undefined
                );
                if (!cancelled) {
                  return { _tag: 'Reject', error: 'Execution changed before cancellation.' };
                }
                return { _tag: 'ExecutionStopCommitted' };
              }
              return { _tag: 'Proceed' };
            }),
          applyActiveStop: (handle, phase, firstStop, reason) =>
            Effect.sync(() => {
              const runtime = handle.data;
              if (interrupt) runtime.resumeQueueAfterInterrupt = true;
              else if (shouldPauseLegacyDrafts) runtime.resumeQueueAfterInterrupt = false;
              this.pendingGoalTurnBySession.delete(sessionId);
              if (firstStop && !runtime.promptStarted && reason.prePromptSession !== 'keep') {
                // Config calls already sent to ACP can outlive the owner interruption.
                // Stop discards that process; Edit & Resend keeps its prepared replacement.
                // Creation/restoration retain their independent terminate-on-cancel fence.
                runtime.terminateSessionOnCancel = true;
              }
              runtime.steerWaitController?.abort();
              const runtimeSession =
                runtime.session ?? this.deps.sessionManager.getSession(sessionId);
              if (
                runtime.cancellationDrain &&
                (runtimeSession?.agentClient?.pendingPromptCompletion ||
                  runtime.pendingSteerConfig?.size)
              ) {
                return;
              }
              if (phase === 'finalizing') {
                this.deps.logger.debug(
                  `[${sessionId}] Stop request received while turn ${runtime.turnId} is finalizing; interrupting owner turn`
                );
                this.requestTurnInterrupt(runtime);
                return;
              }
              if (phase === 'prompting') {
                if (!runtimeSession?.agentClient?.isCreated() || !runtimeSession.acpSessionId) {
                  this.deps.logger.debug(
                    `[${sessionId}] Stop requested while prompt is in flight but ACP session is not ready; interrupting owner turn`
                  );
                  this.requestTurnInterrupt(runtime);
                  return;
                }
                // Keep the owner alive until ACP returns; cancel acknowledgement is not prompt completion.
                this.requestAgentCancelInBackground(runtime, 'active');
                void this.drainCancelledPrompt(runtimeSession, runtime).catch((error: unknown) => {
                  this.deps.logger.warn(
                    `[${sessionId}] Failed to drain cancelled prompt: ${formatErrorMessage(error)}`
                  );
                });
                return;
              }
              this.deps.logger.debug(
                `[${sessionId}] Stop request recorded for turn ${runtime.turnId}; interrupting owner turn`
              );
              this.requestTurnInterrupt(runtime);
            }),
          applyFailSafeStop: (handle) =>
            Effect.sync(() => {
              const runtime = handle.data;
              runtime.steerWaitController?.abort();
              this.requestAgentCancelInBackground(runtime, 'active');
              this.requestTurnInterrupt(runtime);
            }),
          handleInactiveStop: (targetSessionId, targetTurnId) =>
            this.tryPromise(async (): Promise<InactiveStopOutcome<TurnRuntimeState>> => {
              let pausedInbox = false;
              const target = this.operationInbox?.pauseTarget(
                this.deps.workspaceId,
                targetSessionId,
                targetTurnId
              );
              if (this.operationInbox && target && pauseInbox) {
                // A new binding can be visible in SQLite just before its
                // reply is published. Do not pause it without signaling it.
                const publishing = this.turnControl.get(targetSessionId);
                if (publishing?.data.inboxOwner?.id === target.executionId) {
                  return { _tag: 'Retry', error: 'Stop target is being published.' };
                }
                const doc =
                  this.deps.workspaceDocument.sessions?.get(targetSessionId) ??
                  (await this.deps.workspaceDocument.getOrCreateSessionDoc(targetSessionId));
                const port = (await createSessionBackend(doc)).turnSettlement;
                const paused = await this.operationInbox.pause(
                  target,
                  target.executionId,
                  () => this.stopInputs(doc, targetTurnId, port),
                  message.cancelId
                );
                if (paused) {
                  void this.ownBookkeeping(
                    targetSessionId,
                    this.mirrorQueuePause(targetSessionId, true)
                  );
                  const successor = this.turnControl.get(targetSessionId);
                  if (
                    successor?.data.inboxOwner?.input?.inputId === `inbox:${target.executionId}`
                  ) {
                    return {
                      _tag: 'RedirectToSuccessor',
                      successor,
                      turnId: successor.turnId,
                    };
                  }
                  pausedInbox = true;
                }
              }
              // Stop always ends the turn the user sees: with no execution here, the
              // unfinished entry is closed instead of ignored.
              const closure = await this.closeDeadAssistantTurn(targetSessionId, {
                turnId: targetTurnId,
                requireSettledUserTurn: false,
                ...(pausedInbox && target
                  ? {
                      stoppedRelease: {
                        executionId: target.executionId,
                        cancelId: message.cancelId,
                      },
                    }
                  : {}),
              });
              const closedDeadTurn = closure === true;
              if (closedDeadTurn) {
                if (!pausedInbox && shouldPauseLegacyDrafts)
                  await this.mirrorQueuePause(targetSessionId);
                this.refreshCodeCollabSharedStateAfterTurn(targetSessionId);
              }
              const isStaleTargetedInterrupt =
                !shouldPauseLegacyDrafts && this.releasedTurnBySession.has(targetSessionId);
              if (!this.turnControl.get(targetSessionId) && !isStaleTargetedInterrupt) {
                const liveSession = this.deps.sessionManager.getSession(targetSessionId);
                const hasOutOfTurnWork =
                  this.readNativeWorkRunning(liveSession) ||
                  this.deps.outOfTurnPresence?.getOutOfTurnActivity(targetSessionId) != null;
                if (hasOutOfTurnWork) {
                  if (!pausedInbox && !closedDeadTurn && shouldPauseLegacyDrafts) {
                    await this.mirrorQueuePause(targetSessionId);
                  }
                  await Effect.runPromise(this.stopOutOfTurnActivity(targetSessionId, liveSession));
                  if (!closedDeadTurn) {
                    this.refreshCodeCollabSharedStateAfterTurn(targetSessionId);
                  }
                  if (closure !== 'busy') return { _tag: 'Applied' };
                }
              }
              // The pause may already be durable, but an unbound legacy reply
              // can still need its Stop. Let the watcher retry that same ID.
              if (closure === 'busy')
                return { _tag: 'Retry', error: 'Session history is busy. Retry Stop.' };
              if (pausedInbox) return { _tag: 'Applied' };
              if (!closedDeadTurn) {
                const currentTurnId = this.turnControl.get(targetSessionId)?.turnId;
                this.deps.logger.debug(
                  `[${targetSessionId}] Ignoring stop request for stale turn ${targetTurnId} (current=${currentTurnId ?? 'none'})`
                );
              }
              if (interrupt && !this.turnControl.get(targetSessionId)) {
                await this.deps.processMessageQueue(targetSessionId);
              }
              return closedDeadTurn ? { _tag: 'Applied' } : { _tag: 'NotLive' };
            }),
        }
      )
    );
  }

  async getMachineStatus(message: MachineStatusRequestValidated): Promise<MachineStatusResponse> {
    this.deps.logger.debug('Received machine status request');

    try {
      const resources = await this.deps.collectMachineResources();
      // Advisory: an unreadable volume omits disk, never the status answer.
      const disk = message.includeDisk ? await readLodyDataDiskInfo() : undefined;
      return {
        type: 'machine/status_response',
        machineId: this.deps.machineId,
        success: true,
        resources,
        ...(disk ? { disk } : {}),
        lifecycle: this.deps.getMachineLifecycleCapability(),
      };
    } catch (error) {
      const errorMessage = formatErrorMessage(error);
      this.deps.logger.error(`Failed to collect machine status: ${errorMessage}`);
      return {
        type: 'machine/status_response',
        machineId: this.deps.machineId,
        success: false,
        lifecycle: this.deps.getMachineLifecycleCapability(),
        error: errorMessage,
      };
    }
  }

  async pingMachine(message: MachinePingRequestValidated): Promise<MachinePingResponse> {
    this.deps.logger.debug('Received machine ping request');

    return {
      type: 'machine/ping_response',
      machineId: this.deps.machineId,
      requestId: message.requestId,
      success: true,
      message: 'pong',
    };
  }

  private scheduleCreatedSessionCapabilityUpdate(session: ISession, config: SessionConfig): void {
    const capabilities = session.getAcpCapabilities?.();
    const agentConfigId = config.agentConfigId;
    if (!capabilities || !agentConfigId) {
      return;
    }

    void (async () => {
      const sourceVersion =
        session.getAcpCapabilitySourceVersion?.() ??
        getAcpCapabilitySourceVersion({
          cliType: config.agentCliType,
          agentType: config.agentType,
          customAcp: config.customAcp,
          runtimeOverrides: config.runtimeOverrides,
          magpieGatewayUrl: config.magpieGatewayUrl,
          env: config.env,
        });
      await this.deps.workspaceDocument.updateAcpCapabilities(
        this.deps.machineId,
        agentConfigId,
        config.agentCliType,
        config.agentType,
        capabilities.modes,
        capabilities.models,
        capabilities.configOptions,
        undefined,
        capabilities.sessionFork,
        sourceVersion,
        capabilities.modelReasoningEfforts,
        capabilities.acknowledgedSteer,
        capabilities.goalActions,
        {
          sessionTitle: capabilities.sessionTitle,
          systemPrompt: capabilities.systemPrompt,
          rateLimits: capabilities.rateLimits,
          modelCapabilities: capabilities.modelCapabilities,
        }
      );
    })().catch((error: unknown) => {
      this.deps.logger.debug(
        `[${session.sessionId}] Failed to update ACP capabilities from created session: ${formatErrorMessage(
          error
        )}`
      );
    });
  }

  async authenticateMachineAcp(
    message: MachineAcpAuthenticateRequestValidated,
    options: AcpAuthenticationOptions = {}
  ): Promise<MachineAcpAuthenticateResponse> {
    const workflowStartedAt = Date.now();
    const targetRequestId =
      message.action === 'start' ? message.requestId : message.authenticationRequestId;
    const activeAgentType = this.acpAuthenticationManager.getAgentType(targetRequestId);
    const base = {
      type: 'machine/acp-authenticate_response' as const,
      machineId: this.deps.machineId,
      requestId: message.requestId,
      agentType: activeAgentType ?? 'unknown',
    };
    if (message.machineId !== this.deps.machineId) {
      return {
        ...base,
        success: false,
        disposition: 'error',
        error: `Machine mismatch: expected ${this.deps.machineId}, got ${message.machineId}`,
      };
    }

    if (message.action === 'cancel') {
      return {
        ...base,
        ...this.acpAuthenticationManager.cancel(message.authenticationRequestId),
      };
    }
    if (message.action === 'submit-code') {
      return {
        ...base,
        ...this.acpAuthenticationManager.submitAuthorizationCode(
          message.authenticationRequestId,
          message.authorizationCode
        ),
      };
    }
    if (message.action === 'submit-input') {
      return {
        ...base,
        ...this.acpAuthenticationManager.submitAuthenticationInput(
          message.authenticationRequestId,
          message.interactionId,
          message.authenticationInput
        ),
      };
    }

    const cancelled = () => ({
      ...base,
      success: true as const,
      disposition: 'cancelled' as const,
    });
    if (options.signal?.aborted) return cancelled();
    const config = await this.deps.workspaceDocument
      .getAgentConfigForMachineLaunch(message.configId, this.deps.machineId)
      .catch((error: unknown) => {
        if (options.signal?.aborted) return undefined;
        throw error;
      });
    if (options.signal?.aborted) return cancelled();
    if (!config || (config.cliType === 'custom' && !config.customAcp)) {
      return {
        ...base,
        success: false,
        disposition: 'error',
        error: `Provider config not found or invalid on this machine: ${message.configId}`,
      };
    }
    const resolvedBase = { ...base, agentType: config.agentType };
    if (hasManagedAccountProfile(config) || config.profileSharedAssets) {
      assertManagedAgentAccountProfileConfig(config);
    }
    const managedProfile = await resolveProfileForProvider(
      { workspaceId: this.deps.workspaceId, machineId: this.deps.machineId },
      config,
      { allowPending: true }
    ).catch((error: unknown) => {
      if (options.signal?.aborted) return undefined;
      throw error;
    });
    if (options.signal?.aborted) return cancelled();

    const onProgress = (event: AcpAuthenticationProgressEvent): void => {
      if (event.status === 'auth-methods') {
        options.onProgress?.({
          type: 'machine/acp-authentication-progress',
          machineId: this.deps.machineId,
          requestId: message.requestId,
          agentType: config.agentType,
          status: event.status,
          interactionId: event.interactionId,
          authMethods: event.authMethods.map(summarizeAcpAuthMethod),
        });
        return;
      }
      options.onProgress?.({
        type: 'machine/acp-authentication-progress',
        machineId: this.deps.machineId,
        requestId: message.requestId,
        agentType: config.agentType,
        ...event,
      });
    };
    const cancelAuthentication = () => this.acpAuthenticationManager.cancel(message.requestId);
    options.signal?.addEventListener('abort', cancelAuthentication, { once: true });
    try {
      if (options.signal?.aborted) return cancelled();
      const apiKeyProfile = managedProfile?.kind === 'codex-api-key' ? managedProfile : undefined;
      const authentication = this.acpAuthenticationManager.authenticate({
        agentConfigId: config.id,
        requestId: message.requestId,
        cliType: config.cliType,
        agentType: config.agentType,
        customAcp: config.customAcp,
        runtimeOverrides: config.runtimeOverrides,
        magpieGatewayUrl: config.magpieGatewayUrl,
        env: config.env,
        ...(message.methodId ? { methodId: message.methodId } : {}),
        onProgress,
        managedProfile,
        authenticateManagedProfile: apiKeyProfile
          ? async ({ signal, requestInput }) => {
              const frozenBinding = JSON.stringify(config.codexAuth);
              const baseUrl = apiKeyProfile.profile.profile.baseUrl;
              const input = await requestInput(
                {
                  title: 'Codex API Key',
                  description: `Confirm the destination: ${baseUrl}. The key is stored only on this machine.`,
                  fields: [{ id: 'apiKey', type: 'secret', label: 'API Key', required: true }],
                },
                `Enter an API Key for ${baseUrl}`
              );
              const assertCurrent = async () => {
                signal.throwIfAborted();
                const current = await this.deps.workspaceDocument.getAgentConfigForMachineLaunch(
                  config.id,
                  this.deps.machineId
                );
                if (!current || JSON.stringify(current.codexAuth) !== frozenBinding)
                  throw new Error('Provider changed during authentication; try again');
                assertManagedCodexProfileConfig(current);
              };
              await assertCurrent();
              await getCodexProfileStore().withApiKeyCandidate(
                apiKeyProfile.profile,
                String(input.apiKey ?? ''),
                async (candidateKey) => {
                  await this.deps.fetchAcpCapabilities(
                    config.cliType,
                    config.agentType,
                    config.env,
                    config.customAcp,
                    config.runtimeOverrides,
                    {
                      signal,
                      magpieGatewayUrl: config.magpieGatewayUrl,
                      managedProfile: toProfileExecution(apiKeyProfile, candidateKey),
                      verifyCodexCredential: true,
                    }
                  );
                  await assertCurrent();
                },
                signal
              );
            }
          : undefined,
      });
      // authenticate reserves its slot synchronously; catch aborts during registration.
      if (options.signal?.aborted) cancelAuthentication();
      const result = await authentication;
      if (options.signal?.aborted) return cancelled();
      if (result.success && result.disposition === 'authenticated') {
        if (hasManagedAccountProfile(config)) {
          await this.deps.workspaceDocument
            .clearRateLimits(this.deps.machineId, config.id)
            .catch(() => {});
        }
        const refreshController = new AbortController();
        const refreshTimeoutMs = Math.max(
          1,
          Math.min(
            ACP_POST_AUTH_REFRESH_MAX_MS,
            ACP_AUTHENTICATION_WORKFLOW_DEADLINE_MS - (Date.now() - workflowStartedAt)
          )
        );
        const refreshTimeout = setTimeout(() => refreshController.abort(), refreshTimeoutMs);
        refreshTimeout.unref?.();
        let refresh: MachineAcpCapabilitiesRefreshResponse;
        try {
          refresh = await this.refreshMachineAcpCapabilitiesForConfig(
            {
              type: 'machine/acp-capabilities-refresh',
              machineId: message.machineId,
              workspaceId: message.workspaceId,
              configId: message.configId,
              cliType: config.cliType,
              agentType: config.agentType,
              customAcp: config.customAcp,
              runtimeOverrides: config.runtimeOverrides,
              magpieGatewayUrl: config.magpieGatewayUrl,
              env: config.env,
              codexAuth: config.codexAuth,
              accountProfile: config.accountProfile,
              profileSharedAssets: config.profileSharedAssets,
              sessionDefaults: config.sessionDefaults,
              // Authentication changes what the agent will advertise (models and
              // config options gated on the account), and the persisted entry was
              // stamped with the same launch inputs, so only a real probe can tell
              // the caller whether the new credentials actually work.
              force: true,
            },
            {
              signal: options.signal
                ? AbortSignal.any([refreshController.signal, options.signal])
                : refreshController.signal,
            }
          );
        } catch (error) {
          refresh = {
            type: 'machine/acp-capabilities-refresh_response',
            machineId: message.machineId,
            configId: message.configId,
            cliType: config.cliType,
            agentType: config.agentType,
            success: false,
            error: refreshController.signal.aborted
              ? 'Authentication succeeded, but capability verification timed out'
              : formatErrorMessage(error),
          };
        } finally {
          clearTimeout(refreshTimeout);
        }
        if (options.signal?.aborted) return cancelled();
        if (!refresh.success) {
          return {
            ...resolvedBase,
            ...result,
            capabilitiesRefreshed: false,
            authRequired: refresh.authRequired,
            authMethods: refresh.authMethods,
            error: refresh.error ?? 'Authentication succeeded, but capability refresh failed',
          };
        }
        if (hasEmptyModelSelectOption(refresh.capability?.configOptions)) {
          // Auth worked, but the agent's catalog is still degraded: that is not
          // a successful verification, and the caller must not mark the provider
          // verified on the strength of the authentication alone.
          return {
            ...resolvedBase,
            ...result,
            capabilitiesRefreshed: false,
            error: 'Authentication succeeded, but the provider reported no usable models',
          };
        }
        if ((config.codexAuth || config.accountProfile) && isSubscriptionQuotaEligible(config)) {
          void this.refreshProviderRateLimits(config.id).catch(() => {});
        }
        return { ...resolvedBase, ...result, capabilitiesRefreshed: true };
      }

      return { ...resolvedBase, ...result };
    } finally {
      options.signal?.removeEventListener('abort', cancelAuthentication);
    }
  }

  async refreshMachineAcpCapabilities(
    message: MachineAcpCapabilitiesRefreshRequestValidated,
    options: AcpBinaryProgressOptions = {}
  ): Promise<MachineAcpCapabilitiesRefreshResponse> {
    if (message.machineId !== this.deps.machineId) {
      return {
        type: 'machine/acp-capabilities-refresh_response',
        machineId: this.deps.machineId,
        configId: message.configId,
        cliType: 'builtin',
        agentType: 'unknown',
        success: false,
        error: `Machine mismatch: expected ${this.deps.machineId}, got ${message.machineId}`,
      };
    }

    const config = await this.deps.workspaceDocument.getAgentConfigForMachineLaunch(
      message.configId,
      this.deps.machineId
    );
    if (!config) {
      return {
        type: 'machine/acp-capabilities-refresh_response',
        machineId: this.deps.machineId,
        configId: message.configId,
        cliType: 'builtin',
        agentType: 'unknown',
        success: false,
        error: `Provider config not found on this machine: ${message.configId}`,
      };
    }

    return await this.refreshMachineAcpCapabilitiesForConfig(
      {
        ...message,
        cliType: config.cliType,
        agentType: config.agentType,
        customAcp: config.customAcp,
        runtimeOverrides: config.runtimeOverrides,
        magpieGatewayUrl: config.magpieGatewayUrl,
        env: config.env,
        codexAuth: config.codexAuth,
        accountProfile: config.accountProfile,
        profileSharedAssets: config.profileSharedAssets,
        sessionDefaults: config.sessionDefaults,
      },
      options
    );
  }

  async listMachinePiExtensions(configId?: AgentConfigId): Promise<MachinePiExtensionsResponse> {
    try {
      let env: Record<string, string> | undefined;
      if (configId !== undefined) {
        const config = await this.deps.workspaceDocument.getAgentConfigForMachineLaunch(
          configId,
          this.deps.machineId
        );
        if (!config || config.cliType !== 'builtin' || config.agentType !== 'pi') {
          return {
            success: false,
            error: 'Provider config is not a builtin Pi provider on this machine.',
          };
        }
        env = config.env;
      }
      const discovery = await discoverManagedPiExtensions(env);
      return { success: true, discovery };
    } catch (error) {
      return { success: false, error: formatErrorMessage(error) };
    }
  }

  private async refreshMachineAcpCapabilitiesForConfig(
    message: ResolvedMachineAcpCapabilitiesRefreshRequest,
    options: AcpBinaryProgressOptions = {}
  ): Promise<MachineAcpCapabilitiesRefreshResponse> {
    // Config identity is part of the key because the response and cache row are
    // both config-scoped even when two configs share identical launch inputs.
    // A refresh that reads every model's options does more work than one that
    // does not, so the two never share an in-flight probe.
    const dedupeKey = `${computeAcpRefreshDedupeKey(
      message.configId,
      message.cliType,
      message.agentType,
      message.env,
      message.customAcp,
      message.runtimeOverrides,
      message.magpieGatewayUrl
    )}${message.codexAuth ? `:codex=${message.codexAuth.profileId}` : ''}${message.accountProfile ? `:account=${message.accountProfile.profileId}` : ''}${message.profileSharedAssets ? ':shared-assets' : ''}${message.readModelOptions ? ':model-options' : ''}`;

    this.deps.logger.debug(
      `[acp-capabilities] Refresh requested (cliType=${message.cliType} agentType=${message.agentType} force=${message.force === true})`
    );
    if (options.signal?.aborted) {
      throw createAcpRefreshAbortError();
    }

    if (message.force !== true) {
      let cached: AcpCapabilityCacheEntry | undefined;
      try {
        cached = await this.readFreshAcpCapabilityCacheEntry(message);
      } catch (error) {
        // Reading the entry opens the same Machine Flock document the probe would
        // write back to, so a failure here is a failed refresh, reported the same
        // way. Probing anyway would hide a broken document behind a process spawn.
        return this.buildFailedAcpRefreshResponse(message, error);
      }
      if (cached) {
        options.signal?.throwIfAborted();
        return buildAcpCapabilitiesRefreshResponseFromCache(this.deps.machineId, message, cached);
      }
      // Only `force` is a person asking. An automatic refresh must not be what downloads a
      // runtime the user has not run yet.
      if (usesManagedBuiltinRuntime(message)) {
        const runtime = await this.getMachineAcpBinaryStatus({
          type: 'machine/acp-binary-status',
          machineId: this.deps.machineId,
          workspaceId: this.deps.workspaceId,
          agentType: message.agentType,
        });
        if (runtime.success && runtime.status === 'not-installed') {
          return this.buildFailedAcpRefreshResponse(
            message,
            new Error('The agent runtime is not downloaded yet; it downloads on first use')
          );
        }
      }
    }
    if (options.signal?.aborted) {
      throw createAcpRefreshAbortError();
    }

    const invokeProgressSink = (
      sink: AcpBinaryProgressSink | undefined,
      progress: MachineAcpBinaryProgressMessage
    ): void => {
      if (!sink) return;
      try {
        sink(progress);
      } catch (error) {
        this.deps.logger.debug(
          `[acp-capabilities] Ignoring failing progress listener: ${formatErrorMessage(error)}`
        );
      }
    };

    let entry = this.inFlightAcpRefresh.get(dedupeKey);
    if (entry?.controller.signal.aborted) {
      if (this.inFlightAcpRefresh.get(dedupeKey) === entry) {
        this.inFlightAcpRefresh.delete(dedupeKey);
      }
      entry = undefined;
    }
    if (!entry) {
      const controller = new AbortController();
      const consumers = new Map<object, AcpBinaryProgressSink | undefined>();
      let lastProgress: MachineAcpBinaryProgressMessage | undefined;
      let nextEntry!: InFlightAcpRefreshEntry;
      const promise = this.executeAcpRefresh(message, {
        signal: controller.signal,
        onAcpBinaryProgress: (progress) => {
          lastProgress = progress;
          if (nextEntry) nextEntry.lastProgress = progress;
          for (const sink of Array.from(consumers.values())) {
            invokeProgressSink(sink, progress);
          }
        },
      }).finally(() => {
        nextEntry.settled = true;
        if (this.inFlightAcpRefresh.get(dedupeKey) === nextEntry) {
          this.inFlightAcpRefresh.delete(dedupeKey);
        }
      });
      nextEntry = {
        consumers,
        controller,
        promise,
        settled: false,
        lastProgress,
      };
      this.inFlightAcpRefresh.set(dedupeKey, nextEntry);
      entry = nextEntry;
    }

    return await new Promise<MachineAcpCapabilitiesRefreshResponse>((resolve, reject) => {
      let finished = false;
      const consumer = {};
      const release = (): void => {
        options.signal?.removeEventListener('abort', handleAbort);
        entry.consumers.delete(consumer);
        if (!entry.settled && entry.consumers.size === 0) {
          entry.controller.abort();
        }
      };
      const finish = (complete: () => void): void => {
        if (finished) return;
        finished = true;
        release();
        complete();
      };
      const handleAbort = (): void => finish(() => reject(createAcpRefreshAbortError()));

      if (options.signal?.aborted) {
        reject(createAcpRefreshAbortError());
        return;
      }
      entry.consumers.set(consumer, options.onAcpBinaryProgress);
      options.signal?.addEventListener('abort', handleAbort, { once: true });
      if (entry.lastProgress) {
        invokeProgressSink(options.onAcpBinaryProgress, entry.lastProgress);
      }
      if (options.signal?.aborted) {
        handleAbort();
        return;
      }
      void entry.promise.then(
        (response) => finish(() => resolve(response)),
        (error: unknown) => finish(() => reject(error))
      );
    });
  }

  /**
   * The persisted entry when it still describes what a probe would return.
   *
   * A hit requires the exact `capabilitySourceVersion` the current launch inputs
   * would produce, and that this process wrote the entry from the same launch
   * inputs — env included, which the source version mostly does not cover — so
   * editing a runtime override, a custom command, or any env value misses.
   * Lookup failures propagate to the
   * caller, which reports them as a failed refresh rather than probing: a broken
   * Machine Flock document would fail the probe's write-back too.
   */
  private async readFreshAcpCapabilityCacheEntry(
    message: ResolvedMachineAcpCapabilitiesRefreshRequest
  ): Promise<AcpCapabilityCacheEntry | undefined> {
    const expectedSourceVersion = await this.deps.resolveAcpCapabilitySourceVersion({
      cliType: message.cliType,
      agentType: message.agentType,
      customAcp: message.customAcp,
      runtimeOverrides: message.runtimeOverrides,
      magpieGatewayUrl: message.magpieGatewayUrl,
      env: message.env,
    });
    const recordedFingerprint = this.acpCapabilityLaunchInputFingerprints.get(message.configId);
    const entry = await this.deps.workspaceDocument.getAcpCapabilities(
      this.deps.machineId,
      message.configId
    );
    // Session-confirmed models do not prove the project-independent command preview.
    if (entry?.availableCommands === undefined) return undefined;
    const decision = decideAcpCapabilityRefreshCache({
      entry,
      expectedSourceVersion,
      launchInputs:
        recordedFingerprint === undefined
          ? 'unknown'
          : recordedFingerprint === fingerprintAcpLaunchInputs(message)
            ? 'matching'
            : 'changed',
      nowMs: getServerNow(),
    });
    if (!decision.hit) {
      this.deps.logger.debug(
        `[acp-capabilities] Cache miss (cliType=${message.cliType} agentType=${message.agentType} reason=${decision.reason})`
      );
      return undefined;
    }
    this.deps.logger.debug(
      `[acp-capabilities] Served from cache without starting the agent (cliType=${message.cliType} agentType=${message.agentType} sourceVersion=${expectedSourceVersion})`
    );
    return decision.entry;
  }

  private async executeAcpRefresh(
    message: ResolvedMachineAcpCapabilitiesRefreshRequest,
    options: AcpBinaryProgressOptions = {}
  ): Promise<MachineAcpCapabilitiesRefreshResponse> {
    let activeNpxDownload: { version: string } | undefined;
    try {
      options.signal?.throwIfAborted();
      let managedProfile: ResolvedManagedProfile | undefined;
      if (hasManagedAccountProfile(message)) {
        const config = await this.deps.workspaceDocument.getAgentConfigForMachineLaunch(
          message.configId,
          this.deps.machineId
        );
        if (
          !config ||
          JSON.stringify(config.codexAuth) !== JSON.stringify(message.codexAuth) ||
          JSON.stringify(config.accountProfile) !== JSON.stringify(message.accountProfile)
        ) {
          throw new Error('Provider changed during verification');
        }
        managedProfile = await resolveProfileForProvider(
          { workspaceId: this.deps.workspaceId, machineId: this.deps.machineId },
          config,
          { allowPending: true }
        );
        if (!managedProfile || !(await isProfileReady(managedProfile))) {
          throw new AcpAuthenticationRequiredError([]);
        }
      } else {
        await resolveProfileForProvider(
          { workspaceId: this.deps.workspaceId, machineId: this.deps.machineId },
          {
            id: message.configId,
            machineId: this.deps.machineId,
            cliType: message.cliType,
            agentType: message.agentType,
            env: {},
          }
        );
      }
      await this.emitBuiltinRuntimeStatusForRefresh(message, options.onAcpBinaryProgress);
      options.signal?.throwIfAborted();
      const {
        modes,
        models,
        configOptions,
        availableCommands = [],
        sessionFork,
        acknowledgedSteer,
        sessionTitle,
        systemPrompt,
        rateLimits,
        goalActions,
        modelReasoningEfforts,
        modelCapabilities,
        capabilitySourceVersion,
        authMethods,
        modelConfigOptions,
      } = await this.deps.fetchAcpCapabilities(
        message.cliType,
        message.agentType,
        message.env,
        message.customAcp,
        message.runtimeOverrides,
        {
          agentConfigId: message.configId,
          magpieGatewayUrl: message.magpieGatewayUrl,
          sessionDefaults: message.sessionDefaults,
          signal: options.signal,
          managedProfile: managedProfile ? toProfileExecution(managedProfile) : undefined,
          onManagedRuntimeProgress: (event) => {
            if (options.signal?.aborted) return;
            options.onAcpBinaryProgress?.(
              toManagedRuntimeProgressMessage(this.deps.machineId, event)
            );
          },
          onNpxRuntimeProgress: (event) => {
            if (options.signal?.aborted) return;
            activeNpxDownload =
              event.phase === 'downloading' ? { version: event.version } : undefined;
            options.onAcpBinaryProgress?.({
              type: 'machine/acp-binary-progress',
              machineId: this.deps.machineId,
              agentType: message.agentType,
              configId: message.configId,
              status: event.phase,
              version: event.version,
            });
          },
          // Built-in adapters only switch models in-session. A registry or
          // custom agent may persist each switch (registry Cursor rewrites
          // its global default model), so they refresh as before.
          ...(message.readModelOptions && message.cliType === 'builtin'
            ? {
                readModelOptions: {
                  onProgress: (progress) => {
                    if (options.signal?.aborted) return;
                    options.onAcpBinaryProgress?.({
                      type: 'machine/acp-binary-progress',
                      machineId: this.deps.machineId,
                      agentType: message.agentType,
                      status: 'reading-model-options',
                      configId: message.configId,
                      modelId: progress.modelId,
                      modelName: progress.modelName,
                      modelIndex: progress.index,
                      modelCount: progress.total,
                    });
                  },
                },
              }
            : {}),
        }
      );

      options.signal?.throwIfAborted();
      // Only agent-driven providers authenticate through the ACP exchange. A
      // built-in provider signs in with its own native command, and the
      // adapter's advertised methods do not describe it. A probe that could not
      // read the list reports `undefined`, which stays "never asked" rather than
      // claiming the agent offers no way to sign in.
      const advertisedAuthMethods =
        authMethods && usesAcpProtocolAuthentication(message.cliType, message.agentType)
          ? authMethods.map(summarizeAcpAuthMethod)
          : undefined;
      const capability = await this.deps.workspaceDocument.updateAcpCapabilities(
        this.deps.machineId,
        message.configId,
        message.cliType,
        message.agentType,
        modes,
        models,
        configOptions,
        availableCommands,
        sessionFork,
        capabilitySourceVersion ??
          getAcpCapabilitySourceVersion({
            cliType: message.cliType,
            agentType: message.agentType,
            customAcp: message.customAcp,
            runtimeOverrides: message.runtimeOverrides,
            magpieGatewayUrl: message.magpieGatewayUrl,
            env: message.env,
          }),
        modelReasoningEfforts,
        acknowledgedSteer,
        goalActions,
        {
          signal: options.signal,
          sessionTitle,
          systemPrompt,
          rateLimits,
          modelCapabilities,
          authMethods: advertisedAuthMethods,
          modelConfigOptions,
          refreshConfigOptionDefaults: true,
        }
      );
      const regression = capability
        ? classifyAcpCapabilityRegression({ modes, models, configOptions }, capability)
        : null;
      if (regression) {
        // The write kept the earlier usable entry. Report this probe as failed, and leave
        // the launch fingerprint unset, so the next refresh asks the agent again.
        return await this.buildFailedAcpRefreshResponse(
          message,
          new Error(
            regression === 'empty_catalog'
              ? 'The agent reported no models, modes or options; kept the last known ones.'
              : 'The agent omitted its model catalog; kept the last known ones.'
          )
        );
      }
      this.acpCapabilityLaunchInputFingerprints.set(
        message.configId,
        fingerprintAcpLaunchInputs(message)
      );
      if (hasEmptyModelSelectOption(configOptions)) {
        this.deps.logger.warn(
          `[acp-refresh] ${message.cliType}/${message.agentType} advertised a model select with zero options; the persisted entry stays degraded and will be re-probed on the next refresh`,
          { configId: message.configId }
        );
      }

      return {
        type: 'machine/acp-capabilities-refresh_response',
        machineId: this.deps.machineId,
        configId: message.configId,
        cliType: message.cliType,
        agentType: message.agentType,
        success: true,
        modes,
        models,
        configOptions: configOptions?.map((opt) => ({
          id: opt.id,
          name: opt.name,
          category: opt.category,
          optionCount: opt.options.length,
        })),
        capability,
        availableCommands,
        ...(advertisedAuthMethods ? { authMethods: advertisedAuthMethods } : {}),
      };
    } catch (error) {
      if (activeNpxDownload) {
        const errorMessage = formatErrorMessage(error);
        options.onAcpBinaryProgress?.({
          type: 'machine/acp-binary-progress',
          machineId: this.deps.machineId,
          agentType: message.agentType,
          configId: message.configId,
          status: 'error',
          version: activeNpxDownload.version,
          error: errorMessage,
        });
        activeNpxDownload = undefined;
      }
      return this.buildFailedAcpRefreshResponse(message, error);
    }
  }

  private async buildFailedAcpRefreshResponse(
    message: ResolvedMachineAcpCapabilitiesRefreshRequest,
    error: unknown
  ): Promise<MachineAcpCapabilitiesRefreshResponse> {
    const errorMessage = formatErrorMessage(error);
    this.deps.logger.debug(
      `[acp-capabilities] Refresh failed (cliType=${message.cliType} agentType=${message.agentType}): ${errorMessage}`
    );
    const requiredAuthMethods =
      error instanceof AcpAuthenticationRequiredError
        ? error.authMethods.map(summarizeAcpAuthMethod)
        : undefined;
    if (requiredAuthMethods) {
      // The agent answered "authenticate first" before any capability write, yet it did
      // publish its methods. Record them: a Provider added a moment ago becomes a visible
      // sign-in method without a second probe.
      await Promise.resolve()
        .then(() =>
          this.deps.workspaceDocument.updateAcpAuthMethods?.(
            this.deps.machineId,
            message.configId,
            requiredAuthMethods
          )
        )
        .catch((cause: unknown) => {
          this.deps.logger.debug(
            `[acp-capabilities] Could not record advertised methods: ${formatErrorMessage(cause)}`
          );
        });
    }
    return {
      type: 'machine/acp-capabilities-refresh_response',
      machineId: this.deps.machineId,
      configId: message.configId,
      cliType: message.cliType,
      agentType: message.agentType,
      success: false,
      ...(requiredAuthMethods ? { authRequired: true, authMethods: requiredAuthMethods } : {}),
      error: errorMessage,
    };
  }

  private async emitBuiltinRuntimeStatusForRefresh(
    message: ResolvedMachineAcpCapabilitiesRefreshRequest,
    onProgress: AcpBinaryProgressSink | undefined
  ): Promise<void> {
    if (!onProgress || message.cliType !== 'builtin') {
      return;
    }
    if (hasBuiltinRuntimeOverrideValues(message.runtimeOverrides)) {
      return;
    }

    const runtimeName = this.resolveManagedRuntimeName(message.agentType);
    if (!runtimeName) {
      return;
    }
    const status = await getManagedAgentRuntimeManager().getRuntimeStatus(runtimeName);
    onProgress({
      type: 'machine/acp-binary-progress',
      machineId: this.deps.machineId,
      agentType: message.agentType,
      status:
        status.kind === 'installed'
          ? 'installed'
          : status.kind === 'unsupported-platform'
            ? 'unsupported-platform'
            : status.kind === 'incompatible-host'
              ? 'incompatible-host'
              : 'not-installed',
      command: status.kind === 'installed' ? status.command : undefined,
      platformArch: 'platformArch' in status ? status.platformArch : undefined,
      version: 'version' in status ? status.version : undefined,
      current: status.kind === 'incompatible-host' ? status.current : undefined,
      required: status.kind === 'incompatible-host' ? status.required : undefined,
    });
  }

  private resolveManagedRuntimeName(agentType: string): ManagedRuntimeName | null {
    return getManagedBuiltinRuntimeByAgentType(agentType)?.runtimeName ?? null;
  }

  // Both binary handlers below accept a request for a specific machine + agent;
  // share the machine-mismatch and unknown-agent guards so the two response
  // shapes stay in sync. Returns the resolved agent or the error string to embed.
  private resolveAcpBinaryRequest(message: {
    machineId: string;
    agentType: string;
  }):
    | { kind: 'managed-runtime'; runtimeName: ManagedRuntimeName }
    | { kind: 'registry'; agent: RegistryAcpAgent }
    | { error: string } {
    if (message.machineId !== this.deps.machineId) {
      return {
        error: `Machine mismatch: expected ${this.deps.machineId}, got ${message.machineId}`,
      };
    }
    const managedRuntime = getManagedBuiltinRuntimeByAgentType(message.agentType);
    if (managedRuntime) {
      return { kind: 'managed-runtime', runtimeName: managedRuntime.runtimeName };
    }
    const agent = findRegistryAcpAgent(message.agentType);
    if (!agent) {
      return { error: `Unknown registry ACP agent: ${message.agentType}` };
    }
    return { kind: 'registry', agent };
  }

  async getMachineAcpBinaryStatus(
    message: MachineAcpBinaryStatusRequestValidated
  ): Promise<MachineAcpBinaryStatusResponse> {
    const base = {
      type: 'machine/acp-binary-status_response' as const,
      machineId: this.deps.machineId,
      agentType: message.agentType,
    };
    const resolved = this.resolveAcpBinaryRequest(message);
    if ('error' in resolved) {
      return { ...base, success: false, status: 'not-installed', error: resolved.error };
    }
    try {
      if (resolved.kind === 'managed-runtime') {
        const manager = getManagedAgentRuntimeManager();
        const status = await manager.getRuntimeStatus(resolved.runtimeName);
        const runtimeUpdate =
          message.includeRuntimeUpdate && manager.getRuntimeUpdate(resolved.runtimeName, status);
        return {
          ...base,
          success: true,
          status: status.kind,
          ...(runtimeUpdate && { runtimeUpdate }),
          command: status.kind === 'installed' ? status.command : undefined,
          installPath: status.kind === 'installed' ? status.command : undefined,
          platformArch: 'platformArch' in status ? status.platformArch : undefined,
          version: 'version' in status ? status.version : undefined,
          current: status.kind === 'incompatible-host' ? status.current : undefined,
          required: status.kind === 'incompatible-host' ? status.required : undefined,
        };
      }
      const status = await getAcpBinaryManager().getBinaryStatus(resolved.agent);
      return {
        ...base,
        success: true,
        status: status.kind,
        command: status.kind === 'installed' ? status.command : undefined,
        platformArch: 'platformArch' in status ? status.platformArch : undefined,
      };
    } catch (error) {
      return { ...base, success: false, status: 'not-installed', error: formatErrorMessage(error) };
    }
  }

  private async runAcpBinaryInstall(
    key: string,
    progressSink: AcpBinaryProgressSink | undefined,
    install: (emitProgress: AcpBinaryProgressSink) => Promise<MachineAcpBinaryInstallResponse>
  ): Promise<MachineAcpBinaryInstallResponse> {
    let entry = this.inFlightAcpBinaryInstall.get(key);
    if (!entry) {
      const consumers = new Map<object, AcpBinaryProgressSink | undefined>();
      let nextEntry!: InFlightAcpBinaryInstallEntry;
      const promise = install((progress) => {
        for (const sink of consumers.values()) {
          sink?.(progress);
        }
      }).finally(() => {
        if (this.inFlightAcpBinaryInstall.get(key) === nextEntry) {
          this.inFlightAcpBinaryInstall.delete(key);
        }
      });
      nextEntry = { consumers, promise };
      this.inFlightAcpBinaryInstall.set(key, nextEntry);
      entry = nextEntry;
    }

    const consumer = {};
    entry.consumers.set(consumer, progressSink);
    try {
      return await entry.promise;
    } finally {
      entry.consumers.delete(consumer);
    }
  }

  async installMachineAcpBinary(
    message: MachineAcpBinaryInstallRequestValidated,
    options: AcpBinaryProgressOptions = {}
  ): Promise<MachineAcpBinaryInstallResponse> {
    const base = {
      type: 'machine/acp-binary-install_response' as const,
      machineId: this.deps.machineId,
      agentType: message.agentType,
    };
    const resolved = this.resolveAcpBinaryRequest(message);
    if ('error' in resolved) {
      return { ...base, success: false, error: resolved.error };
    }
    if (resolved.kind === 'managed-runtime') {
      return await this.runAcpBinaryInstall(
        `managed:${resolved.runtimeName}`,
        options.onAcpBinaryProgress,
        async (emitProgress) => {
          try {
            this.deps.logger.debug(`[managed-runtime] Installing ${resolved.runtimeName}`);
            const runtimeStatus = await getManagedAgentRuntimeManager().getRuntimeStatus(
              resolved.runtimeName
            );
            emitProgress({
              type: 'machine/acp-binary-progress',
              machineId: this.deps.machineId,
              agentType: message.agentType,
              status:
                runtimeStatus.kind === 'installed'
                  ? 'installed'
                  : runtimeStatus.kind === 'unsupported-platform'
                    ? 'unsupported-platform'
                    : runtimeStatus.kind === 'incompatible-host'
                      ? 'incompatible-host'
                      : 'not-installed',
              command: runtimeStatus.kind === 'installed' ? runtimeStatus.command : undefined,
              platformArch:
                'platformArch' in runtimeStatus ? runtimeStatus.platformArch : undefined,
              version: 'version' in runtimeStatus ? runtimeStatus.version : undefined,
              current:
                runtimeStatus.kind === 'incompatible-host' ? runtimeStatus.current : undefined,
              required:
                runtimeStatus.kind === 'incompatible-host' ? runtimeStatus.required : undefined,
            });
            if (runtimeStatus.kind === 'incompatible-host') {
              const displayName =
                getManagedBuiltinRuntimeByRuntimeName(resolved.runtimeName)?.displayName ??
                resolved.runtimeName;
              return {
                ...base,
                success: false,
                error: `${displayName} requires Node >=${runtimeStatus.required}; current Node is ${runtimeStatus.current}`,
              };
            }
            const installation = await getManagedAgentRuntimeManager().ensureCurrentRuntime(
              resolved.runtimeName,
              {
                onProgress: (event) => {
                  emitProgress(toManagedRuntimeProgressMessage(this.deps.machineId, event));
                },
              }
            );
            await getManagedAgentRuntimeManager().pruneSupersededVersions(resolved.runtimeName);
            return {
              ...base,
              success: true,
              command: installation.command,
              installPath: installation.command,
              version: installation.version,
            };
          } catch (error) {
            // Managed-runtime install failures should emit sanitized PostHog
            // diagnostics with the concrete fetch/HTTP/verify reason.
            const errorMessage =
              error instanceof ManagedRuntimeUnsupportedPlatformError
                ? error.message
                : formatManagedRuntimeFailureMessage(error);
            const runtimeDiagnostics = getManagedAgentRuntimeManager().getDiagnostics(
              resolved.runtimeName
            );
            captureCli(
              'managed_runtime/install_failed',
              {
                workspace_id: this.deps.workspaceId,
                machine_id: this.deps.machineId,
                agent_type: message.agentType,
                runtime_name: resolved.runtimeName,
                runtime_version: runtimeDiagnostics.version,
                platform_arch: runtimeDiagnostics.platformArch,
                proxy_env_present: runtimeDiagnostics.proxyEnvPresent,
                proxy_configured_for_runtime_url: runtimeDiagnostics.proxyConfiguredForRuntimeUrl,
                source: 'explicit_install',
                reason: classifyManagedRuntimeFailureReason(error),
                error_message: truncateAnalyticsString(errorMessage),
              },
              { tier: 'A' }
            );
            this.deps.logger.debug(
              `[managed-runtime] Install failed for ${resolved.runtimeName}: ${errorMessage}`
            );
            emitProgress({
              type: 'machine/acp-binary-progress',
              machineId: this.deps.machineId,
              agentType: message.agentType,
              status: 'error',
              error: errorMessage,
            });
            return { ...base, success: false, error: errorMessage };
          }
        }
      );
    }
    const agent = resolved.agent;
    return await this.runAcpBinaryInstall(
      `${agent.id}@${agent.version}`,
      options.onAcpBinaryProgress,
      async (emitProgress) => {
        try {
          this.deps.logger.debug(`[acp-binary] Installing ${agent.id}@${agent.version}`);
          const status = await getAcpBinaryManager().getBinaryStatus(agent);
          emitProgress({
            type: 'machine/acp-binary-progress',
            machineId: this.deps.machineId,
            agentType: message.agentType,
            status:
              status.kind === 'installed'
                ? 'installed'
                : status.kind === 'unsupported-platform'
                  ? 'unsupported-platform'
                  : status.kind === 'not-applicable'
                    ? 'installed'
                    : 'not-installed',
            command: status.kind === 'installed' ? status.command : undefined,
            platformArch: 'platformArch' in status ? status.platformArch : undefined,
          });
          if (status.kind === 'not-installed') {
            emitProgress({
              type: 'machine/acp-binary-progress',
              machineId: this.deps.machineId,
              agentType: message.agentType,
              status: 'downloading',
              platformArch: status.platformArch,
            });
          }
          const launch = await getAcpBinaryManager().ensureBinary(agent);
          emitProgress({
            type: 'machine/acp-binary-progress',
            machineId: this.deps.machineId,
            agentType: message.agentType,
            status: 'installed',
            command: launch.command,
          });
          return { ...base, success: true, command: launch.command };
        } catch (error) {
          const errorMessage =
            error instanceof AcpBinaryUnsupportedPlatformError
              ? error.message
              : formatErrorMessage(error);
          this.deps.logger.debug(`[acp-binary] Install failed for ${agent.id}: ${errorMessage}`);
          emitProgress({
            type: 'machine/acp-binary-progress',
            machineId: this.deps.machineId,
            agentType: message.agentType,
            status: 'error',
            error: errorMessage,
          });
          return { ...base, success: false, error: errorMessage };
        }
      }
    );
  }
}

/**
 * The refresh response a cache hit returns.
 *
 * It repeats the persisted entry rather than re-deriving anything, so a caller
 * cannot tell a hit from a probe except by how fast it answered: the renderer
 * writes `capability` straight into its Machine Flock rows either way.
 */
const buildAcpCapabilitiesRefreshResponseFromCache = (
  machineId: MachineId,
  message: ResolvedMachineAcpCapabilitiesRefreshRequest,
  capability: AcpCapabilityCacheEntry
): MachineAcpCapabilitiesRefreshResponse => ({
  type: 'machine/acp-capabilities-refresh_response',
  machineId,
  configId: message.configId,
  cliType: message.cliType,
  agentType: message.agentType,
  success: true,
  modes: capability.modes.map((mode) => ({
    id: mode.id,
    name: mode.name,
    description: mode.description ?? undefined,
  })),
  models: capability.models.map((model) => ({
    modelId: model.modelId,
    name: model.name ?? undefined,
    description: model.description ?? undefined,
  })),
  configOptions: capability.configOptions?.map((option) => ({
    id: option.id,
    name: option.name,
    category: option.category,
    optionCount: option.options.length,
  })),
  capability,
  availableCommands: capability.availableCommands,
  ...(capability.authMethods ? { authMethods: capability.authMethods } : {}),
});

const findRegistryAcpAgent = (agentType: string): RegistryAcpAgent | undefined =>
  REGISTRY_ACP_AGENTS.find((agent) => agent.id === agentType);

// NUL separates field segments and \x01 separates env pairs so equivalent
// env maps produce identical keys and ambiguous separators in values can't
// collide. Env vars on POSIX cannot contain either control character.
/**
 * In-memory identity of everything a capability probe is launched with. Hashed
 * only so the long-lived map does not retain another plaintext copy of the env;
 * it is never persisted, synced, or logged.
 */
const fingerprintAcpLaunchInputs = (inputs: {
  configId: AgentConfigId;
  cliType: AgentConfigCliType;
  agentType: string;
  env?: Record<string, string>;
  customAcp?: CustomAcpLaunchSpec;
  runtimeOverrides?: BuiltinRuntimeOverrides;
  magpieGatewayUrl?: string;
  codexAuth?: AgentConfigMeta['codexAuth'];
  accountProfile?: AgentConfigMeta['accountProfile'];
  profileSharedAssets?: AgentConfigMeta['profileSharedAssets'];
  sessionDefaults?: AgentConfigMeta['sessionDefaults'];
}): string =>
  createHash('sha256')
    .update(
      computeAcpRefreshDedupeKey(
        inputs.configId,
        inputs.cliType,
        inputs.agentType,
        inputs.env,
        inputs.customAcp,
        inputs.runtimeOverrides,
        inputs.magpieGatewayUrl
      )
    )
    // The probe applies these, so a cached probe taken under other defaults/profile settings is stale.
    .update(
      `\x00${JSON.stringify({
        sessionDefaults: inputs.sessionDefaults ?? null,
        codexAuth: inputs.codexAuth ?? null,
        accountProfile: inputs.accountProfile ?? null,
        profileSharedAssets: inputs.profileSharedAssets === true,
      })}`
    )
    .digest('hex');

const computeAcpRefreshDedupeKey = (
  configId: AgentConfigId,
  cliType: AgentConfigCliType,
  agentType: string,
  env: Record<string, string> | undefined,
  customAcp?: CustomAcpLaunchSpec,
  runtimeOverrides?: BuiltinRuntimeOverrides,
  magpieGatewayUrl?: string
): string => {
  const sortedKeys = env ? Object.keys(env).sort() : [];
  const envSerialized = sortedKeys.map((k) => `${k}=${env![k]}`).join('\x01');
  const customSerialized = customAcp ? serializeCustomAcpLaunchSpec(customAcp) : '';
  const runtimeOverrideSerialized = runtimeOverrides
    ? Object.entries(runtimeOverrides)
        .filter(([, value]) =>
          Array.isArray(value)
            ? value.length > 0
            : typeof value === 'string' && value.trim().length > 0
        )
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, value]) => `${key}=${Array.isArray(value) ? JSON.stringify(value) : value}`)
        .join('\x01')
    : '';
  return `${configId}\x00${cliType}\x00${agentType}\x00${envSerialized}\x00${customSerialized}\x00${runtimeOverrideSerialized}\x00${magpieGatewayUrl ?? ''}`;
};
