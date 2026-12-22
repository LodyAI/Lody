import { Effect } from 'effect';
import { applyMachineAgentLaunch } from '@/lib/machine-agent-rows';
import { getLodyDataDir } from '@lody/shared/node/installation-profile';
import { WorkspaceGitService } from './workspace-git-service';
import {
  reconcileProjectMemberLink,
  resolveProjectFileRoots,
} from './worktree/project-member-access';
import {
  containedProjectGroupWorkdir,
  materializeProjectGroup,
  projectGroupDirectory,
  resolveProjectGroupRepositories,
} from './worktree/project-worktrees';
import {
  resolveAccountProfileLegacy,
  resolveGitIdentityPreferenceLegacy,
} from './git-identity-policy';
import { inspectMachineGitIdentityAsync, type MachineGitIdentity } from './git-identity';
import { readWorkspaceMemberGitIdentity } from '@/lib/workspace-git-identity-store';
import {
  acquireSessionCredentialsLegacy,
  createOwnerNativeSessionCredentials,
  nativeSessionCredentials,
  type SessionCredentials,
} from './session-credentials';
import { GitCredentialContextError } from '@/lib/git-credential-broker';
import { applyNonOwnerShellEnv } from '@/lib/non-owner-shell-env';
import path from 'node:path';
import fs from 'node:fs';
import {
  ensureCredentialHelperAtPath,
  getCredentialHelperPath,
  buildCredentialHelperValueForPath,
} from '@/lib/git-credential-helper-script';
import { EventEmitter } from 'eventemitter3';
import os from 'os';
import { randomUUID } from 'node:crypto';
import { McpAuthenticationLegacy } from '@/mcp/authentication/legacy';

import {
  DEFAULT_MEMBER_GIT_IDENTITY_PREFERENCE,
  type GitIdentityAccountProfile,
  type MemberGitIdentityPreference,
  SessionId,
  ACPSessionId,
  type AcpSessionNotification,
  type AgentConfigCliType,
  type AgentType,
  type MessageContent,
  SessionStatusFactory,
  MachineId,
  getManagedBuiltinRuntimeByAgentType,
  getManagedBuiltinRuntimeByRuntimeName,
  isManagedBuiltinAgentType,
  RepoId,
  SessionContextWindowUsage,
  WorkspaceId,
  type AgentConfigId,
  type LocalProjectId,
  type McpServerId,
  type ProjectRef,
  getSessionRoomId,
  isLoroRepoDocDeleted,
  resolveSessionAcpTargetId,
  type SessionMeta,
  encodeProjectPreparationProgress,
  isMissingEmail,
  getServerNow,
  type ExecutionApprovalItem,
  type WorktreeSetupScriptConfig,
  SESSION_WORKSPACE_RESUME_WARNING_SOURCE,
} from '@lody/shared';
import { Logger } from '@/utils/logger';
import { SessionConfig, SessionOutputEvent, SessionErrorEvent, SessionExitEvent } from './types';
import {
  isTransientSessionStartError,
  recordIncompleteStartCleanup,
  type SessionStartStage,
} from './session-start-stage';
import { LoroDocumentManager } from '../lib/loro/doc';
import {
  AgentClient,
  type AcpWriteTextFileEvidence,
  type AcpStartupStageEvent,
  type AgentClientOptions,
  type AgentSessionWarning,
  type ImageGenerationBeginEvent,
  type ImageGenerationEndEvent,
} from '@/agent/agent-client';
import type {
  RequestPermissionRequest,
  RequestPermissionResponse,
} from '@/agent/drivers/protocol-driver';
import { TerminalManager } from './terminal-manager';
import { resolveACPProcessLaunchAsync } from '@/agent/setting';
import {
  classifyManagedRuntimeFailureReason,
  formatManagedRuntimeFailureMessage,
  getManagedAgentRuntimeManager,
  ManagedRuntimeError,
  type ManagedRuntimeName,
  type ManagedRuntimeProgressEvent,
} from '@/agent/managed-agent-runtime';
import { buildGitHubCloneUrl, deriveRepoIdFromGitHubRepo, redactUrlAuth } from '@/utils/github';
import { getDefaultGitHostService } from '@/lib/git-hosts';
import { appendGitConfigEnvOverlay } from '@/lib/git/git-config-env';
import { createSessionPullRequestLinks } from '@/lib/session-pr-links';
import {
  GitCredentialBroker,
  LODY_GIT_CRED_BROKER_STATE_FILE_ENV,
  LODY_GIT_CRED_CONTEXT_TOKEN_ENV,
  LODY_GIT_CRED_CONTEXT_FILE_ENV,
} from '@/lib/git-credential-broker';
import type { CloudGithubTokenManager, CloudPort } from '@lody/platform';
import { clearManagedGhTokenEnv } from '@/lib/gh-token-env';
import {
  ensureGhShimScript,
  getGhShimHostBinDir,
  prependGhShimBinDirToPath,
} from '@/lib/gh-shim-script';
import { ensureLodyBashEnvForGhShim, shouldInjectBashEnvForGhShim } from '@/lib/lody-bashenv';
import { ensureLodyZdotdirForGhShim, shouldInjectZdotdirForGhShim } from '@/lib/lody-zdotdir';
import type {
  LodyPromptSuggestion,
  RateLimitsSnapshot,
  SessionUsageUpdate,
} from 'acp-extension-core';
import {
  clearWorktreeArtifactsCleaned,
  hasWorktreeArtifactsCleaned,
} from './worktree/worktree-artifact-cleaner';
import { getWorktreeManager, type WorktreeGitAuth } from './worktree/worktree-manager';
import type {
  GitCredentialBrokerAuth,
  WorktreeManager,
  WorktreeManagerConfig,
  WorktreeManagerSource,
} from './worktree/worktree-manager';
import { readLocalProjectWorktreeSetup } from './worktree/worktree-setup-config-store';
import { resolveTerminalWorkdirFromMetadata } from '@/lib/terminal-workdir-resolver';
import { createWorktreeScriptHistoryRecorder } from './worktree/worktree-script-history';
import { createSessionBackend } from './session-backend';
import { getMachineAgentStore } from '@/lib/machine-agent-rows';
import {
  mayRunShared,
  needsOwnerApproval,
  scriptApprovalItem,
  stdioApprovalItem,
} from '@/lib/execution-approval';
import { runSetupKeepingLocalFiles } from './worktree/worktree-reclaim';
import { runWorktreeSetup } from './worktree/worktree-setup-runner';
import {
  deriveRepoIdFromGitLabRepo,
  deriveRepoIdFromLocalProjectPath,
} from '@lody/shared/node/worktree-paths';
import {
  localProjectsLegacy,
  type LocalProjectWorktreeBase,
} from '@lody/shared/node/local-project';
import { describeLocalWorktreeBaseRefresh } from './worktree/local-worktree-base-notice';
import { ensureDefaultSessionWorkdir, Session } from './session';
import {
  calculateAutomaticSessionSandboxLimits,
  createSessionSandboxFactory,
  type SessionSandboxFactory,
  type SessionSandboxLimits,
  type SessionResourceAccounting,
} from './session-sandbox';
import { formatErrorMessage, formatErrorWithCauses } from '@/utils/format-error';
import { captureCli } from '@/lib/analytics/posthog';
import { getEffectiveMemoryLimitBytes } from '@/utils/memory';
import { withSlowOperationWarning } from '@/utils/slow-operation-warning';
import { setLocalAcpSessionArchived } from '@/agent/acp-runner';
import { withoutElectronBootstrapCredentials } from '@/electron-bootstrap-env';
import { withTimeout } from '@/lib/loro/timeout-utils';
import { TURN_BUDGETS } from './turn-budgets';
import { resolveGitHubRepoWorktreeConfig } from './worktree/worktree-config-resolver';
import type { AcpCapabilitiesResult } from '@/agent/acp-capability-normalization';
import {
  resolveWorkspaceLocalProjectRootPathWithRetry,
  readMachineLocalProjects,
  readLocalProjectRootResolveSyncTimeoutMs,
} from '@/lib/local-project-meta';
import {
  loadSessionMcpCatalog,
  readSessionMcpAuthRevisions,
  readSessionMcpConfigFingerprint,
  type SessionMcpMount,
} from '@/agent/session-mcp-resolver';
import { waitForMcpCatalogBaseline } from '@/lib/workspace-mcp-store';

function formatManagedRuntimeProgressDetail(event: ManagedRuntimeProgressEvent): string {
  const runtimeLabel =
    getManagedBuiltinRuntimeByRuntimeName(event.runtimeName)?.displayName ?? event.runtimeName;
  switch (event.phase) {
    case 'downloading':
      return event.percent !== undefined
        ? `Downloading ${runtimeLabel} runtime ${event.percent}%`
        : `Downloading ${runtimeLabel} runtime`;
    case 'verifying':
      return `Verifying ${runtimeLabel} runtime`;
    case 'extracting':
      return `Extracting ${runtimeLabel} runtime`;
    case 'publishing':
      return `Installing ${runtimeLabel} runtime`;
    case 'complete':
      return `${runtimeLabel} runtime ready`;
  }
  return `Preparing ${runtimeLabel} runtime`;
}

function resolveManagedRuntimeNameForBuiltin(agentType: string): ManagedRuntimeName | undefined {
  return getManagedBuiltinRuntimeByAgentType(agentType)?.runtimeName;
}

function truncateAnalyticsString(value: string, maxLength = 1_000): string {
  return value.length > maxLength ? `${value.slice(0, maxLength)}...` : value;
}

// Some call paths provide only githubRepoUrl; derive owner/repo so we still
// bootstrap the broker + git env injection (avoids prompt-disabled failures).
const tryDeriveGitHubRepoFromUrl = (rawUrl?: string): string | null => {
  if (!rawUrl) return null;
  try {
    const url = new URL(rawUrl);
    const host = url.hostname.toLowerCase();
    if (host !== 'github.com' && host !== 'www.github.com') {
      return null;
    }
    if (url.protocol !== 'https:') {
      return null;
    }
    const cleanedPath = url.pathname
      .replace(/^\/+/, '')
      .replace(/\/+$/, '')
      .replace(/\.git$/i, '');
    const parts = cleanedPath.split('/').filter(Boolean);
    if (parts.length < 2) return null;
    const owner = parts[0];
    const repo = parts[1];
    if (!owner || !repo) return null;
    return `${owner}/${repo}`;
  } catch {
    return null;
  }
};

/**
 * How long teardown waits for an in-flight create to reach a terminable state
 * before detaching it. Generous enough for a cold ACP start (the slowest healthy
 * one observed was 249s), while keeping a wedged create from hanging shutdown.
 */
const PENDING_CREATE_TERMINATE_TIMEOUT_MS = 300_000;
const PENDING_CREATE_TERMINATE_TIMED_OUT = Symbol('pending-create-terminate-timed-out');

export type GitIdentityOptions = {
  preferMachineIdentity: boolean;
  /** Requester's workspace Git commit identity preference (defaults to auto, no override). */
  preference?: MemberGitIdentityPreference;
  /** Resolved cloud account profile (name, email, githubLogin, githubAccountId). */
  accountProfile?: GitIdentityAccountProfile;
  /** Pre-probed machine/repository Git identity to avoid duplicate `git config` subprocesses. */
  machine?: MachineGitIdentity;
};

type SessionWorktreeTarget = {
  manager: WorktreeManager;
  managerConfig: Omit<WorktreeManagerConfig, 'logger'>;
};

type ResolvedAcpProcessLaunch = Awaited<ReturnType<typeof resolveACPProcessLaunchAsync>>;

export interface ISession {
  agentClient: AgentClient | null;
  acpSessionId: ACPSessionId | null;
  sessionId: SessionId;
  terminalManager: TerminalManager;
  createAgent(config: CreateAgentConfig): Promise<string>;
  getAcpCapabilities?(): AcpCapabilitiesResult | null;
  getAcpCapabilitySourceVersion?(): string | null;
  getProviderBinding?(): import('./automation-observations').ProviderBinding | undefined;
  getAgentIdentity?(): {
    agentConfigId?: AgentConfigId;
    cliType: AgentConfigCliType;
    agentType: AgentType;
  };
  getMemoryBinding?(): SessionConfig['memory'];
  getMcpServerIds?(): Readonly<SessionConfig['mcpServerIds']>;
  getMcpMount?(): SessionMcpMount | undefined;
  getWorkdir(): string;
  /**
   * Host-side working directory for file operations.
   *
   * Returns null if the session has no host path mapping.
   */
  getHostWorkdir(): string | null;
  /** Existing host path only; never creates a directory or prepares a runtime. */
  peekHostWorkdir?(): string | null;
  getParentSessionId(): SessionId | undefined;
  /** Machine-held inputs that chose this process's directories; synced metadata may differ. */
  getExecutionScope?(): Pick<SessionConfig, 'project' | 'projectRun' | 'parentSessionId'>;
  applyExecutionPlaneLimits(limits: SessionSandboxLimits): Promise<void>;
  readResourceAccounting?(): Promise<SessionMonitorRuntimeInfo['accounting']>;
  getMonitorRuntimeInfo(): Promise<SessionMonitorRuntimeInfo>;
  exec(command: string, args: string[], workdir: string, isAI: boolean): Promise<string>;
  terminate(force?: boolean): Promise<void>;
  /** False once the agent process has exited or termination has started. */
  hasLiveAgentProcess?(): boolean;
  /**
   * Update git identity for commits made in this session.
   * This should be called when a new user sends a chat request to an existing session.
   */
  updateGitIdentity(
    userName: string,
    userEmail: string,
    userId: string | undefined,
    options: GitIdentityOptions
  ): void;
  /**
   * Return the already-resolved effective git identity only when it belongs to
   * the requested user. Forks use this as an optimistic local fast path.
   */
  getGitIdentityForUser?(userId: string): {
    id: string;
    name: string;
    email: string;
  } | null;
  /**
   * Update environment variables for this session.
   * Takes effect on all subsequent exec() calls (each exec spawns a new process).
   */
  updateEnv(env: Record<string, string | undefined>): void;
  getGitHubCredentials(): SessionCredentials;
  validateMcpRequester?(userId: string): Promise<void>;
}

export type SessionMonitorRuntimeInfo = {
  sessionId: SessionId;
  parentSessionId: SessionId | null;
  agentCliType: AgentConfigCliType;
  agentType: string;
  startedAtMs: number;
  runtimeStatus: 'created' | 'failed' | 'running' | 'stopping' | 'terminated';
  accounting: SessionResourceAccounting;
};

export interface CreateAgentConfig {
  withManagedProvider?: (
    spawn: () => Promise<import('./session-sandbox').SessionProcessHandle>
  ) => Promise<import('./session-sandbox').SessionProcessHandle>;
  resolveWorktreeProject?: AgentClientOptions['resolveWorktreeProject'];
  resolveAdditionalDirectories?: AgentClientOptions['resolveAdditionalDirectories'];
  cliType: AgentConfigCliType;
  agentType: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
  capabilitySourceVersion?: string;
  /** A retry must confirm the managed Codex provider still authorizes this process. */
  revalidateManagedCodexProfile?: () => Promise<void>;
  /**
   * Optional ACP session id to attempt to resume. This is a per-agent-start hint and is intentionally
   * not stored on the session instance because sessions can be reused, and persisting
   * it would make retries/fallbacks accidentally re-use stale resume ids.
   */
  resumeSessionId?: ACPSessionId;
  /** Source ACP session id for a native `session/fork` startup. Never replayed. */
  forkSessionId?: ACPSessionId;
  /** Provider-native turn id used as the source boundary for a turn-addressed fork. */
  forkSessionTurnId?: string;
  abortSignal?: AbortSignal;
  onStartupStage?: (event: AcpStartupStageEvent) => void;
  onUpdateMessage: (message: AcpSessionNotification) => void;
  onRequestPermission: AgentClientOptions['onRequestPermission'];
  onUsageUpdate: (usage: SessionUsageUpdate, accountingId?: string) => void;
  onContextWindowUsageUpdate: (usage: SessionContextWindowUsage) => void;
  onRateLimitUpdate: (snapshot: RateLimitsSnapshot) => void;
  onPromptSuggestion?: (suggestion: LodyPromptSuggestion) => void;
  onThreadGoalUpdated: (goal: Extract<MessageContent, { type: 'goal' }>) => void;
  onThreadGoalCleared: (threadId: string) => void;
  onSessionTitleUpdate: (title: string) => void;
  onNativeWorkChanged?: (work: import('../agent/agent-client').NativeAgentWork) => void;
  onAgentWarning: (warning: AgentSessionWarning) => void;
  loadExternalMcpServers: NonNullable<AgentClientOptions['loadExternalMcpServers']>;
  releaseExternalMcpServers?: () => Promise<void>;
  onImageGenerationBegin: (event: ImageGenerationBeginEvent) => void;
  onImageGenerationEnd: (event: ImageGenerationEndEvent) => void;
  onWriteTextFile: (event: AcpWriteTextFileEvidence) => void | Promise<void>;
}

export type ForkWorktreePrepareConfig = Pick<
  SessionConfig,
  | 'workspaceId'
  | 'requesterUserId'
  | 'machineId'
  | 'project'
  | 'githubRepo'
  | 'branch'
  | 'worktreeStartPoint'
  | 'deferWorktreeMetaPersistence'
  | 'workdir'
  | 'env'
  | 'worktreeSetup'
  | 'onPresencePhase'
  | 'onStartStage'
> & {
  sessionId: SessionId;
};

export type ForkWorktreeCleanupConfig = Pick<
  SessionConfig,
  'project' | 'branch' | 'workdir' | 'repoId' | 'githubRepoUrl'
> & {
  sessionId: SessionId;
};

export type AgentStartConfig = {
  /**
   * ACP session id to resume when starting the agent, if the ACP agent supports it.
   * Kept separate from SessionConfig because it only applies to a single ACP startup attempt.
   */
  resumeSessionId?: ACPSessionId;
  /** Source ACP session id for a native `session/fork` startup. */
  forkSessionId?: ACPSessionId;
  /** Provider-native turn id used as the source boundary for a turn-addressed fork. */
  forkSessionTurnId?: string;
  /** Let a higher-level saga publish the ACP id with the complete target meta. */
  deferAcpSessionIdPersistence?: boolean;
  /** A native continuation cannot adopt a replacement conversation or replay history. */
  requireExactResume?: boolean;
};

export type SessionTerminatedEvent = {
  sessionId: SessionId;
  exitCode?: number;
  [key: string]: unknown;
};

interface SessionManagerEvents {
  create: (sessionId: SessionId, exec: ISession) => void;
  output: (output: SessionOutputEvent) => void;
  error: (error: SessionErrorEvent) => void;
  exit: (exit: SessionExitEvent) => void;
  terminated: (exit: SessionTerminatedEvent) => void;
  onACPUpdateMessage: (sessionId: SessionId, message: AcpSessionNotification) => void;
  onUsageUpdate: (event: {
    sessionId: SessionId;
    acpSessionId: ACPSessionId;
    usage: SessionUsageUpdate;
    accountingId?: string;
  }) => void;
  onContextWindowUsageUpdate: (sessionId: SessionId, usage: SessionContextWindowUsage) => void;
  onPromptSuggestion: (sessionId: SessionId, suggestion: LodyPromptSuggestion) => void;
  onRateLimitUpdate: (
    machineId: MachineId,
    agentConfigId: AgentConfigId | undefined,
    cliType: string,
    snapshot: RateLimitsSnapshot,
    binding: import('./automation-observations').ProviderBinding | undefined
  ) => void;
  onThreadGoalUpdated: (
    sessionId: SessionId,
    goal: Extract<MessageContent, { type: 'goal' }>
  ) => void;
  onThreadGoalCleared: (sessionId: SessionId, threadId: string) => void;
  onSessionTitleUpdate: (sessionId: SessionId, title: string) => void;
  onNativeWorkChanged: (
    sessionId: SessionId,
    work: import('../agent/agent-client').NativeAgentWork
  ) => void;
  onAgentWarning: (sessionId: SessionId, warning: AgentSessionWarning) => void;
  onImageGenerationBegin: (sessionId: SessionId, event: ImageGenerationBeginEvent) => void;
  onImageGenerationEnd: (sessionId: SessionId, event: ImageGenerationEndEvent) => void;
  onWriteTextFile: (sessionId: SessionId, event: AcpWriteTextFileEvidence) => void;
  ping: () => void;
}

export class SessionManager extends EventEmitter<SessionManagerEvents> {
  protected logger: Logger;
  protected machineId: MachineId;
  protected workspaceId: WorkspaceId;
  protected token: string;
  private githubTokenManager: CloudGithubTokenManager | null = null;
  private gitCredentialBroker: GitCredentialBroker | null = null;
  private readonly pluginToolMounts = new WeakMap<ISession, () => boolean>();
  hasTurnScopedPluginTools(session: ISession) {
    return this.pluginToolMounts.has(session);
  }
  pluginToolMountExpired(session: ISession) {
    return this.pluginToolMounts.get(session)?.() === false;
  }
  private readonly sessions = new Map<SessionId, Session>();
  private readonly gitIdentityProfileCache = new Map<
    string,
    { profile: GitIdentityAccountProfile; expiresAt: number }
  >();
  /** Per-instance listener teardown for `detachSession`; see `registerSessionEvents`. */
  private readonly sessionEventDetachers = new WeakMap<ISession, () => void>();
  private readonly pendingSessionCreates = new Map<SessionId, Promise<ISession>>();
  private readonly worktreeSetupReruns = new Map<string, Promise<void>>();
  private readonly pendingCreateParentBySession = new Map<SessionId, SessionId>();
  private readonly pendingCreateControllers = new Map<SessionId, AbortController>();
  private readonly pendingTerminationPromises = new Map<SessionId, Promise<void>>();
  private readonly sessionSandboxFactory: SessionSandboxFactory;
  private readonly cloudPort: CloudPort;
  private readonly cloudMachine: boolean;
  readonly mcpAuthentication: McpAuthenticationLegacy;
  capturePluginToolTurn?: (id: SessionId) =>
    | {
        turnId: string;
        sourceTurnId: string;
        userId: string;
        isCurrent(): boolean;
        executeHostCall: import('../plugins/machine-host-port').DispatchMachineHostCall;
      }
    | undefined;
  // Rebalance requests are serialized because the per-session limit is derived from a
  // shared machine-wide budget. This avoids create/exit races briefly applying stale
  // shares of the 90% execution-plane budget. See docs/exec-sandbox.md.
  private sandboxRebalanceChain: Promise<void> = Promise.resolve();
  private readonly archiveObservations = new Map<
    SessionId,
    { done: Promise<void>; repeat: boolean }
  >();
  private readonly nativeArchiveJobs = new Map<SessionId, Promise<unknown>>();
  private activeNativeArchiveSyncs = 0;
  private readonly nativeArchiveSyncQueue: Array<{
    sessionId: SessionId;
    archived: boolean;
    priority: number;
    wake: () => void;
    supersede: () => void;
  }> = [];
  // Shutdown aborts archive transitions, whose ACP children do not belong to a Session.
  private readonly archiveTransitionLifetime = new AbortController();
  private readonly syncAgentSessionArchive: typeof setLocalAcpSessionArchived;
  private readonly now: () => number;
  private requestPermissionHandler?: (
    sessionId: SessionId,
    requestId: string,
    request: RequestPermissionRequest,
    agentClient: AgentClient,
    signal?: AbortSignal
  ) => Promise<RequestPermissionResponse>;

  constructor(
    logger: Logger,
    token: string,
    machineId: MachineId,
    workspaceId: WorkspaceId,
    protected workspaceDocument: LoroDocumentManager,
    options: {
      sessionSandboxFactory?: SessionSandboxFactory;
      cloudPort: CloudPort;
      cloudMachine?: boolean;
      syncAgentSessionArchive?: typeof setLocalAcpSessionArchived;
      now?: () => number;
    }
  ) {
    super();
    this.logger = logger;
    this.token = token;
    this.machineId = machineId;
    this.workspaceId = workspaceId;
    if (!options.cloudPort) {
      throw new Error('SessionManager requires an assembled CloudPort');
    }
    this.cloudPort = options.cloudPort;
    this.cloudMachine = options.cloudMachine ?? false;
    this.syncAgentSessionArchive = options.syncAgentSessionArchive ?? setLocalAcpSessionArchived;
    this.now = options.now ?? Date.now;
    this.mcpAuthentication = new McpAuthenticationLegacy({
      machineId,
      workspaceId,
      userId: options.cloudPort.identity.userId,
      onReadiness: (serverId, readiness) => {
        void workspaceDocument
          .writeMcpReadiness(machineId, serverId, readiness)
          .catch((error: unknown) =>
            this.logger.debug(`MCP readiness publish failed: ${formatErrorMessage(error)}`)
          );
      },
      now: getServerNow,
    });
    this.sessionSandboxFactory =
      options.sessionSandboxFactory ?? createSessionSandboxFactory({ logger: this.logger });
  }

  /**
   * If a session is currently being created (worktree + ACP startup), callers should wait
   * for that in-flight promise instead of assuming the session is ready.
   *
   * This avoids race conditions where the server sends chat requests while a session is still
   * initializing.
   */
  getPendingSession(sessionId: SessionId): Promise<ISession> | null {
    return this.pendingSessionCreates.get(sessionId) ?? null;
  }

  /**
   * Detach a create that will never be awaited again, so the deduplication map
   * stops handing the same promise to every retry.
   *
   * `createSession` returns the cached in-flight promise for a session id, and
   * that entry is only removed by the promise's own `finally`. A create wedged
   * inside a managed-runtime install or ACP startup therefore never settles,
   * never clears its entry, and turns every subsequent attempt into the same
   * stall. Callers that have given up (the initialization stall watchdog) must
   * detach it here instead.
   *
   * Git identity preflight is cancelled immediately. Other dependencies may
   * still finish after cancellation, so they are reaped instead: if the
   * abandoned create ever produces a Session, that Session is terminated rather
   * than left as an orphan process. Returns whether an entry was detached.
   */
  abandonPendingSessionCreate(sessionId: SessionId, reason: string): boolean {
    const pending = this.pendingSessionCreates.get(sessionId);
    if (!pending) {
      return false;
    }
    this.pendingCreateControllers.get(sessionId)?.abort(new Error(reason));
    this.pendingCreateControllers.delete(sessionId);
    this.pendingSessionCreates.delete(sessionId);
    this.logger.warn(
      `[${sessionId}] Abandoning in-flight session create (${reason}); a retry will start a new one`
    );
    void pending.then(
      async (session) => {
        // The create finished after all. Its Session was never handed to a
        // caller, so it is an orphan: terminate it — but DETACH it first, for
        // the same reason as the `createAgent` failure path. `createSessionInner`
        // already registered the manager's listeners on it, and `onTerminated`
        // deletes `sessions[event.sessionId]` by ID and forwards `terminated` to
        // MessageHandler. Left attached, the orphan's death would unregister a
        // retry's healthy replacement under the same id and finalize its live
        // turn as "the agent died". `detachSession` is keyed by instance, so the
        // replacement's registration survives.
        this.detachSession(session);
        try {
          await session.terminate(true);
          this.logger.debug(
            `[${sessionId}] Terminated orphaned session from abandoned create (${reason})`
          );
        } catch (error) {
          this.logger.debug(
            `[${sessionId}] Failed to terminate orphaned session from abandoned create: ${formatErrorMessage(error)}`
          );
        }
      },
      () => undefined
    );
    return true;
  }

  async createSession(config: SessionConfig, agentStart?: AgentStartConfig): Promise<ISession> {
    if (!config.assumeDocExisting) {
      const sessionId = await this.workspaceDocument.createSession(
        config.machineId,
        config.agentCliType,
        config.agentType,
        config.title
      );
      config.sessionId = sessionId;
    }

    const sessionId = config.sessionId;
    if (!sessionId) {
      throw new Error('SessionId is required to create a session');
    }

    const existing = this.pendingSessionCreates.get(sessionId);
    if (existing) {
      return await existing;
    }

    // Register ownership before any startup work so concurrent creates share one attempt.
    const controller = new AbortController();
    this.pendingCreateControllers.set(sessionId, controller);
    if (config.parentSessionId) {
      this.pendingCreateParentBySession.set(sessionId, config.parentSessionId);
    }
    const promise = Promise.resolve()
      .then(
        async () => await this.createSessionInnerWithAgent(config, agentStart, controller.signal)
      )
      .finally(() => {
        if (this.pendingSessionCreates.get(sessionId) === promise) {
          this.pendingSessionCreates.delete(sessionId);
          this.pendingCreateParentBySession.delete(sessionId);
        }
        if (this.pendingCreateControllers.get(sessionId) === controller) {
          this.pendingCreateControllers.delete(sessionId);
        }
      });
    this.pendingSessionCreates.set(sessionId, promise);
    return await promise;
  }

  /**
   * Terminate a session whether it is already resident or still starting.
   * Returns only after a resident or still-starting session has stopped.
   */
  async requestSessionTerminate(
    sessionId: SessionId,
    force: boolean = true
  ): Promise<'terminated' | 'not-found'> {
    this.pendingCreateControllers
      .get(sessionId)
      ?.abort(new Error('Session initialization cancelled'));
    const existingTermination = this.pendingTerminationPromises.get(sessionId);
    if (existingTermination) {
      await existingTermination;
      return 'terminated';
    }
    if (this.sessions.has(sessionId)) {
      await this.terminateSession(sessionId, force);
      return 'terminated';
    }
    const pendingCreate = this.pendingSessionCreates.get(sessionId);
    if (pendingCreate) {
      const termination = pendingCreate.then(
        async (session) => await session.terminate(force),
        () => undefined
      );
      this.pendingTerminationPromises.set(sessionId, termination);
      const clearTermination = () => {
        if (this.pendingTerminationPromises.get(sessionId) === termination) {
          this.pendingTerminationPromises.delete(sessionId);
        }
      };
      void termination.then(clearTermination, clearTermination);
      // A create wedged in a managed-runtime install or ACP startup never
      // settles, so awaiting it outright makes teardown hang with it. Wait only
      // as long as a create plausibly needs to reach a terminable state, then
      // detach: `abandonPendingSessionCreate` keeps reaping it, so a Session
      // that materializes later is still terminated rather than orphaned. The
      // deadline is raced through a sentinel rather than a rejection so a
      // genuine terminate failure still propagates to the caller.
      let deadlineTimer: NodeJS.Timeout | undefined;
      const deadline = new Promise<typeof PENDING_CREATE_TERMINATE_TIMED_OUT>((resolve) => {
        deadlineTimer = setTimeout(
          () => resolve(PENDING_CREATE_TERMINATE_TIMED_OUT),
          PENDING_CREATE_TERMINATE_TIMEOUT_MS
        );
        deadlineTimer.unref?.();
      });
      try {
        const outcome = await Promise.race([termination, deadline]);
        if (outcome === PENDING_CREATE_TERMINATE_TIMED_OUT) {
          clearTermination();
          this.abandonPendingSessionCreate(sessionId, 'terminate-timeout');
        }
      } finally {
        if (deadlineTimer) {
          clearTimeout(deadlineTimer);
        }
      }
      return 'terminated';
    }
    return 'not-found';
  }

  async initialize(): Promise<void> {
    this.logger.debug('Session manager initialized');
  }

  private buildCreateAgentConfig(
    session: Session,
    config: SessionConfig,
    launch: ResolvedAcpProcessLaunch,
    options?: {
      resumeSessionId?: ACPSessionId;
      forkSessionId?: ACPSessionId;
      forkSessionTurnId?: string;
      abortSignal?: AbortSignal;
      onStartupStage?: (event: AcpStartupStageEvent) => void;
    }
  ): CreateAgentConfig {
    const sessionId = config.sessionId!;
    const mcpOwner = randomUUID();
    const mcpRequesterUserId = config.requesterUserId;
    const bindings = new Map<
      string,
      Promise<{ entry: import('@lody/shared').ResolvedMcpServer; release: () => Promise<void> }>
    >();
    const admitWorkflow = (kind: 'acpProviders' | 'mcpServers', id: string) =>
      mcpRequesterUserId === this.cloudPort.identity.userId
        ? undefined
        : this.workspaceDocument.authorizeWorkflowChild(
            sessionId,
            mcpRequesterUserId,
            config.project?.kind === 'local' ? config.project.localProjectId : undefined,
            config.agentRoleId,
            kind,
            id
          );
    const localProjectId =
      config.project?.kind === 'local' ? config.project.localProjectId : undefined;
    return {
      cliType: config.agentCliType,
      agentType: config.agentType,
      command: launch.command,
      args: launch.args,
      env: launch.env,
      resolveAdditionalDirectories: config.projectRun
        ? async (supported) => {
            const ownerId = config.parentSessionId ?? config.sessionId!;
            const owner = new WorkspaceGitService({
              workspaceDocument: this.workspaceDocument,
              logger: this.logger,
            });
            let directories: string[] = [];
            const unavailable: string[] = [];
            await owner.updateProjectRun(ownerId, async (snapshot) => {
              await config.authorizeExecutionInputs?.({ projectRun: snapshot });
              const roots = await resolveProjectFileRoots(
                session.getWorkdir(),
                snapshot,
                this.machineId,
                (id) => this.resolveLocalProjectRootPath(id),
                // A resume continues without a directory Member that is no longer available.
                config.resume
                  ? (id, error) => unavailable.push(`${id}: ${formatErrorMessage(error)}`)
                  : undefined,
                false
              );
              for (const [id, member] of Object.entries(snapshot.members)) {
                if (member.access !== 'additional' && member.access !== 'link') continue;
                const target = roots.find((root) => root.id === `member:${id}`);
                if (!target) continue;
                if (member.placement.kind !== 'root') throw new Error('Invalid directory member');
                // A sibling tab's link stays; the snapshot says what exists.
                const linked = await reconcileProjectMemberLink(
                  roots[0]!.absolutePath,
                  member.placement.dir,
                  target.absolutePath,
                  supported
                );
                member.access = linked ? 'link' : 'additional';
              }
              config.projectRun = snapshot;
              directories = supported ? roots.slice(1).map((root) => root.absolutePath) : [];
              return snapshot;
            });
            if (unavailable.length)
              this.emit('onAgentWarning', sessionId, {
                source: SESSION_WORKSPACE_RESUME_WARNING_SOURCE,
                message: `Project group directories are unavailable: ${unavailable.join('; ')}`,
              });
            return directories;
          }
        : undefined,
      resolveWorktreeProject: config.projectRun
        ? async () => ({ version: 1, originProjectPath: projectGroupDirectory(config.projectRun!) })
        : localProjectId
          ? async () => {
              const originProjectPath = await this.resolveLocalProjectRootPath(localProjectId);
              if (
                config.resume &&
                !(
                  originProjectPath &&
                  fs.statSync(originProjectPath, { throwIfNoEntry: false })?.isDirectory()
                )
              ) {
                // The optional identity is omitted; the native thread keeps the one it recorded.
                this.logger.debug(
                  `[${sessionId}] Resuming without worktree project identity: local project ${localProjectId} is unavailable`
                );
                return undefined;
              }
              if (!originProjectPath) throw new Error(`Local project not found: ${localProjectId}`);
              return { version: 1, originProjectPath };
            }
          : undefined,
      capabilitySourceVersion: launch.capabilitySourceVersion,
      revalidateManagedCodexProfile:
        config.managedProfile?.kind === 'codex-chatgpt'
          ? async () => {
              const current = { ...config };
              await this.freezeProfile(current);
              config.managedProfile = current.managedProfile;
            }
          : undefined,
      resumeSessionId: options?.resumeSessionId,
      forkSessionId: options?.forkSessionId,
      forkSessionTurnId: options?.forkSessionTurnId,
      abortSignal: options?.abortSignal,
      onStartupStage: options?.onStartupStage,
      onUpdateMessage: (update) => {
        this.emit('onACPUpdateMessage', sessionId, update);
      },
      onRequestPermission: (requestId, request, signal) => {
        if (!this.requestPermissionHandler) {
          this.logger.debug(`[${sessionId}] Permission handler not configured`);
          return Promise.resolve({ outcome: { outcome: 'cancelled' } });
        }
        return this.requestPermissionHandler(
          sessionId,
          requestId,
          request,
          session.agentClient!,
          signal
        );
      },
      onUsageUpdate: (usage: SessionUsageUpdate, accountingId?: string) => {
        const currentAcpSessionId = session.acpSessionId;
        if (!currentAcpSessionId) {
          this.logger.debug(
            `[${sessionId}] Dropping usage update: ACP session ID not available yet`
          );
          return;
        }
        this.emit('onUsageUpdate', {
          sessionId,
          acpSessionId: currentAcpSessionId,
          usage,
          accountingId,
        });
      },
      onContextWindowUsageUpdate: (usage: SessionContextWindowUsage) => {
        this.emit('onContextWindowUsageUpdate', sessionId, usage);
      },
      onPromptSuggestion: (suggestion) => {
        this.emit('onPromptSuggestion', sessionId, suggestion);
      },
      onRateLimitUpdate: (snapshot: RateLimitsSnapshot) => {
        if (
          config.agentConfigId ||
          (config.agentCliType === 'builtin' && isManagedBuiltinAgentType(config.agentType))
        ) {
          this.emit(
            'onRateLimitUpdate',
            this.machineId,
            config.agentConfigId,
            config.agentType,
            snapshot,
            session.getProviderBinding?.()
          );
        }
      },
      onThreadGoalUpdated: (goal) => this.emit('onThreadGoalUpdated', sessionId, goal),
      onThreadGoalCleared: (threadId) => this.emit('onThreadGoalCleared', sessionId, threadId),
      onSessionTitleUpdate: (title) => this.emit('onSessionTitleUpdate', sessionId, title),
      onNativeWorkChanged: (work) => {
        if (this.sessions.get(sessionId) === session)
          this.emit('onNativeWorkChanged', sessionId, work);
      },
      onAgentWarning: (warning) => this.emit('onAgentWarning', sessionId, warning),
      loadExternalMcpServers: async () => {
        const base = await loadSessionMcpCatalog({
          repo: this.workspaceDocument.repo,
          waitForCatalogBaseline: () =>
            waitForMcpCatalogBaseline(this.workspaceDocument, this.workspaceId),
          workspaceId: this.workspaceId,
          sessionId,
          selectedIds: config.mcpServerIds.filter((id) => !id.startsWith('plugin:')),
          logger: this.logger,
          env: this.mcpEnvironmentFor(mcpRequesterUserId),
          prepare: (entry, resolved) =>
            this.mcpAuthentication.prepare(entry, resolved, mcpOwner, mcpRequesterUserId),
          getAuthRevision: this.mcpAuthRevisionFor(mcpRequesterUserId),
          mayRunStdio: (entry) => this.mayRunSharedExecution(stdioApprovalItem(entry)!),
        });
        const selected = new Set<string>(
          config.mcpServerIds.filter((id) => id.startsWith('plugin:'))
        );
        const workflowSelected = selected.size > 0 || config.agentRoleId?.startsWith('plugin:');
        const turn = this.capturePluginToolTurn?.(sessionId);
        if (!workflowSelected && !turn) return base;
        const runtime = await this.workspaceDocument.pluginRuntime?.();
        if (!runtime) {
          if (workflowSelected) throw Error('Workflow server forbidden');
          return base;
        }
        const { Registry } = await import('../plugins/workflow/plugin-registry');
        const rows = workflowSelected
          ? await runtime.runPromise(Effect.map(Registry, (r) => r.workflow.catalog()))
          : [];
        for (const row of rows)
          for (const id of row.roles.get(config.agentRoleId ?? '')?.mcpServers ?? [])
            selected.add(id);
        const servers: import('@lody/shared').ResolvedMcpServer[] = [];
        if (
          turn &&
          turn.userId === mcpRequesterUserId &&
          (await runtime.runPromise(Effect.map(Registry, (r) => r.sessionTools()))).length &&
          turn.isCurrent()
        ) {
          const key = `lody-plugin-tools:${turn.turnId}:${turn.sourceTurnId}`;
          for (const [old, binding] of bindings)
            if (old.startsWith('lody-plugin-tools:') && old !== key) {
              bindings.delete(old);
              await (await binding).release();
            }
          let binding = bindings.get(key);
          if (!binding) {
            binding = import('../plugins/workflow/plugin-tool-mcp').then(({ bindPluginToolMcp }) =>
              bindPluginToolMcp(
                runtime,
                {
                  ...turn,
                  sessionId,
                  projectId: localProjectId,
                  executeHostCall: turn.executeHostCall,
                },
                async (toolCallId, signal) => {
                  const { createSessionBackend } = await import('./session-backend');
                  const history = await createSessionBackend(
                    await this.workspaceDocument.getOrCreateSessionDoc(sessionId)
                  );
                  return {
                    documents: this.workspaceDocument,
                    history,
                    sessionId,
                    turnId: turn.turnId,
                    toolCallId,
                    signal,
                    authorize: async () => {
                      if (!turn.isCurrent()) throw Error('Plugin turn ended');
                    },
                  };
                }
              )
            );
            bindings.set(key, binding);
          }
          servers.push((await binding).entry);
          this.pluginToolMounts.set(session, turn.isCurrent);
        }
        for (const id of selected) {
          const row = rows.find((g) => g.mcpServers.has(id))?.mcpServers.get(id);
          if (!row) throw Error('Workflow MCP unavailable');
          let binding = bindings.get(id);
          if (!binding) {
            const { bindWorkflowStdio, bindWorkflowHttp, spawnWorkflowMcp } =
              await import('../plugins/workflow/plugin-mcp-session');
            binding = spawnWorkflowMcp(
              runtime,
              id,
              options?.abortSignal,
              await admitWorkflow('mcpServers', id)
            ).then(async (child) =>
              child.socketPath
                ? await bindWorkflowHttp(id, child, child.socketPath)
                : await bindWorkflowStdio(id, child)
            );
            bindings.set(id, binding);
          }
          servers.push((await binding).entry);
        }
        return (capabilities) => {
          const native = base(capabilities);
          return { ...native, servers: [...native.servers, ...servers] };
        };
      },
      releaseExternalMcpServers: async () => {
        try {
          await Promise.all(
            [...bindings.values()].map((b) =>
              b.then(
                (v) => v.release(),
                () => {}
              )
            )
          );
        } finally {
          bindings.clear();
          await this.mcpAuthentication.release(mcpOwner);
        }
      },
      onImageGenerationBegin: (event) => this.emit('onImageGenerationBegin', sessionId, event),
      onImageGenerationEnd: (event) => this.emit('onImageGenerationEnd', sessionId, event),
      onWriteTextFile: (event) => {
        this.emit('onWriteTextFile', sessionId, event);
      },
    };
  }

  private async createSessionInnerWithAgent(
    config: SessionConfig,
    agentStart?: AgentStartConfig,
    signal?: AbortSignal
  ): Promise<ISession> {
    signal?.throwIfAborted();
    this.reportStartStage(config, 'credentials');
    await this.freezeProfile(config);
    signal?.throwIfAborted();
    if (config.sessionId && agentStart?.resumeSessionId && !agentStart.forkSessionId) {
      await this.archiveObservations.get(config.sessionId)?.done;
      signal?.throwIfAborted();
    }
    const requestedResumeSessionId = agentStart?.resumeSessionId;
    const requestedForkSessionId = agentStart?.forkSessionId;
    const requestedForkSessionTurnId = agentStart?.forkSessionTurnId;
    if (requestedResumeSessionId && requestedForkSessionId) {
      throw new Error('ACP resume and fork startup hints are mutually exclusive');
    }
    const credentials = await this.prepareGitHubRepoSessionConfig(config, signal);
    let session: Session | undefined;
    let usageState: 'starting' | 'active' | 'failed' = 'starting';
    const pendingUsage: Parameters<CreateAgentConfig['onUsageUpdate']>[] = [];
    // Overlap ACP runtime binary resolution (fs/metadata check or download) with
    // worktree creation, git fetch, setup scripts, and git-identity resolution.
    // Scope its AbortController to this attempt so an earlier startup failure
    // cancels any unconsumed download and silences late presence callbacks.
    const launchResolutionStartedAt = performance.now();
    let managedRuntimeReadyLogged = false;
    let inAgentRuntimeStage = false;
    let latestManagedRuntimeDetail: string | undefined;
    let launchSettled = false;
    const launchAbortController = new AbortController();
    const forwardParentAbort = () => {
      launchAbortController.abort(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    if (signal?.aborted) {
      forwardParentAbort();
    } else {
      signal?.addEventListener('abort', forwardParentAbort, { once: true });
    }
    const isPluginProvider = Boolean(config.agentConfigId?.startsWith('plugin:'));
    const onManagedRuntimeProgress = (
      event: Parameters<
        NonNullable<Parameters<typeof resolveACPProcessLaunchAsync>[0]['onManagedRuntimeProgress']>
      >[0]
    ) => {
      if (launchAbortController.signal.aborted) return;
      const detail = formatManagedRuntimeProgressDetail(event);
      if (event.phase === 'complete') {
        latestManagedRuntimeDetail = undefined;
        if (!managedRuntimeReadyLogged) {
          managedRuntimeReadyLogged = true;
          this.logger.debug(
            `[${config.sessionId}] Managed runtime ready in ${Math.round(performance.now() - launchResolutionStartedAt)}ms (runtime=${event.runtimeName})`
          );
        }
      } else {
        latestManagedRuntimeDetail = detail;
      }
      if (inAgentRuntimeStage) {
        config.onPresencePhase?.('managed-runtime', detail);
      }
    };
    const prestartedLaunchPromise: Promise<ResolvedAcpProcessLaunch> | undefined = isPluginProvider
      ? undefined
      : resolveACPProcessLaunchAsync({
          signal: launchAbortController.signal,
          agentConfigId: config.agentConfigId,
          magpieGatewayUrl: config.magpieGatewayUrl,
          cliType: config.agentCliType,
          agentType: config.agentType,
          customAcp: config.customAcp,
          runtimeOverrides: config.runtimeOverrides,
          env: config.env,
          onManagedRuntimeProgress,
        });
    // Observe early rejections while worktree setup is still running so an earlier
    // failure never triggers an unhandled rejection from the overlapped launch leg.
    void prestartedLaunchPromise?.catch(() => {});
    try {
      this.logger.debug(
        `[${config.sessionId}] Creating session (cliType=${config.agentCliType} agentType=${config.agentType} assumeDocExisting=${
          config.assumeDocExisting ? 'yes' : 'no'
        } resumeWorkdir=${config.resume ? 'yes' : 'no'} acpResumeSessionId=${
          requestedResumeSessionId ?? 'none'
        } acpForkSessionId=${requestedForkSessionId ?? 'none'} repoId=${
          config.repoId ?? 'none'
        } repoUrl=${config.githubRepoUrl ? redactUrlAuth(config.githubRepoUrl) : 'none'})`
      );
      await this.workspaceDocument.getOrCreateSessionDoc(config.sessionId!);
      this.logger.debug(`[${config.sessionId}] Session will enter create inner`);
      session = await withSlowOperationWarning(
        this.createSessionInner(config, credentials, signal),
        this.logger,
        'session.createSessionInner',
        config.sessionId!
      );
      const sessionId = config.sessionId!;
      this.logger.debug(`[${sessionId}] Session workdir resolved: ${session.getWorkdir()}`);
      signal?.throwIfAborted();
      this.reportStartStage(config, 'git-identity');
      config.onPresencePhase?.('initializing', 'Resolving Git identity');
      const gitIdentityOptions = await this.resolveGitIdentityOptions(
        config.requesterUserId,
        signal,
        sessionId,
        session.getWorkdir()
      );
      signal?.throwIfAborted();
      session.updateGitIdentity(
        config.userName,
        config.userEmail,
        config.requesterUserId,
        gitIdentityOptions
      );
      config.onPresencePhase?.(
        requestedResumeSessionId ? 'resuming' : 'acp',
        'Resolving agent runtime'
      );
      let acpSessionId: string | undefined;

      this.reportStartStage(config, 'agent-runtime');
      let withManagedProvider: CreateAgentConfig['withManagedProvider'];
      if (isPluginProvider) {
        const id = config.agentConfigId!,
          runtime = await this.workspaceDocument.pluginRuntime?.();
        if (
          !runtime ||
          config.agentCliType !== 'builtin' ||
          config.customAcp ||
          config.runtimeOverrides ||
          config.magpieGatewayUrl
        )
          throw Error('Workflow provider unavailable');
        const { Registry } = await import('../plugins/workflow/plugin-registry');
        const bind = await runtime.runPromise(
          Effect.map(Registry, (r) => r.workflow.provider(id, config.agentType))
        );
        const admit =
          config.requesterUserId === this.cloudPort.identity.userId
            ? undefined
            : await this.workspaceDocument.authorizeWorkflowChild(
                sessionId,
                config.requesterUserId,
                config.project?.kind === 'local' ? config.project.localProjectId : undefined,
                config.agentRoleId,
                'acpProviders',
                id
              );
        withManagedProvider = (spawn) => {
          admit?.();
          return bind(spawn);
        };
      }
      inAgentRuntimeStage = true;
      if (latestManagedRuntimeDetail) {
        config.onPresencePhase?.('managed-runtime', latestManagedRuntimeDetail);
      }
      const launch: ResolvedAcpProcessLaunch = await (
        prestartedLaunchPromise ??
        resolveACPProcessLaunchAsync({
          signal: launchAbortController.signal,
          agentConfigId: config.agentConfigId,
          magpieGatewayUrl: config.magpieGatewayUrl,
          cliType: config.agentCliType,
          agentType: config.agentType,
          customAcp: config.customAcp,
          runtimeOverrides: config.runtimeOverrides,
          env: config.env,
          onManagedRuntimeProgress,
        })
      )
        .finally(() => {
          launchSettled = true;
          inAgentRuntimeStage = false;
        })
        .catch((error: unknown) => {
          if (error instanceof ManagedRuntimeError) {
            const runtimeName = resolveManagedRuntimeNameForBuiltin(config.agentType);
            const runtimeDiagnostics = runtimeName
              ? getManagedAgentRuntimeManager().getDiagnostics(runtimeName)
              : undefined;
            captureCli(
              'managed_runtime/install_failed',
              {
                workspace_id: config.workspaceId,
                session_id: sessionId,
                machine_id: config.machineId,
                agent_type: config.agentType,
                ...(runtimeName ? { runtime_name: runtimeName } : {}),
                ...(runtimeDiagnostics
                  ? {
                      runtime_version: runtimeDiagnostics.version,
                      platform_arch: runtimeDiagnostics.platformArch,
                      proxy_env_present: runtimeDiagnostics.proxyEnvPresent,
                      proxy_configured_for_runtime_url:
                        runtimeDiagnostics.proxyConfiguredForRuntimeUrl,
                    }
                  : {}),
                source: 'session_start',
                reason: classifyManagedRuntimeFailureReason(error),
                error_message: truncateAnalyticsString(formatManagedRuntimeFailureMessage(error)),
              },
              { tier: 'A' }
            );
          }
          throw error;
        });
      const sessionDoc = await this.workspaceDocument.getOrCreateSessionDoc(sessionId);
      const publishAcpStep = (step: 'spawn' | 'initialize' | 'new-session') => {
        if (step === 'new-session' && requestedResumeSessionId) {
          config.onPresencePhase?.('resuming', 'Resuming agent session');
          return;
        }
        const detail =
          step === 'spawn'
            ? 'Starting agent process'
            : step === 'initialize'
              ? 'Negotiating ACP capabilities'
              : 'Creating ACP session';
        config.onPresencePhase?.('acp', detail);
      };

      signal?.throwIfAborted();
      this.reportStartStage(config, 'agent-start');
      publishAcpStep('spawn');
      this.logger.debug(`[${sessionId}] About to call session.createAgent`);
      try {
        const agentConfig = this.buildCreateAgentConfig(session, config, launch, {
          resumeSessionId: requestedResumeSessionId,
          forkSessionId: requestedForkSessionId,
          forkSessionTurnId: requestedForkSessionTurnId,
          abortSignal: signal,
          onStartupStage: (event) => {
            if (event.type === 'initialize_start') {
              publishAcpStep('initialize');
            } else if (event.type === 'new_session_start') {
              publishAcpStep('new-session');
            }
          },
        });
        agentConfig.withManagedProvider = withManagedProvider;
        const deliverUsage = agentConfig.onUsageUpdate;
        agentConfig.onUsageUpdate = (usage, accountingId) => {
          if (usageState === 'starting') pendingUsage.push([usage, accountingId]);
          else if (usageState === 'active') deliverUsage(usage, accountingId);
        };
        acpSessionId = await withSlowOperationWarning(
          session.createAgent(agentConfig),
          this.logger,
          `session.createAgent(resume=${requestedResumeSessionId ? 'yes' : 'no'})`,
          sessionId
        );
        this.logger.debug(`[${sessionId}] createAgent returned successfully`);
      } catch (error) {
        this.logger.error(
          `[${config.sessionId}] Failed to create agent: ${error instanceof Error ? error.message : 'Unknown error'}`
        );
        // This instance never left `createSession`, so nobody upstream holds it
        // and nobody may observe its death. Detach it BEFORE terminate: the
        // Session still emits `terminated`/`exit` while it kills its processes,
        // and with the manager listeners attached those events reach
        // MessageHandler as "the session running turn X died". The handler then
        // finalizes the live turn (clears its ACP update target, stamps the
        // assistant entry finished) even though the caller is about to recover —
        // e.g. the execution service falls back from a failed ACP resume to a
        // history-replay session — and every update from the replacement agent
        // is dropped for lack of a target. The trade-off: a startup crash no
        // longer produces an `exit`-driven idle-status write; the rejected
        // promise is the only signal, and the caller owns the recovery.
        this.detachSession(session);
        try {
          await session.terminate(true);
        } catch (terminateError) {
          this.logger.debug(
            `[${sessionId}] Failed to terminate session after createAgent failure: ${formatErrorMessage(
              terminateError
            )}`
          );
        }
        throw error;
      }

      signal?.throwIfAborted();
      if (requestedResumeSessionId) {
        if (acpSessionId === requestedResumeSessionId) {
          this.logger.debug(`[${sessionId}] ACP resume confirmed (acpSessionId=${acpSessionId})`);
        } else {
          this.logger.debug(
            `[${sessionId}] ACP resume not honored (requested=${requestedResumeSessionId} actual=${
              acpSessionId ?? 'unknown'
            })`
          );
        }
      }

      if (
        agentStart?.requireExactResume &&
        (!requestedResumeSessionId || acpSessionId !== requestedResumeSessionId)
      )
        throw new Error('AUTOMATION_NATIVE_RESUME_UNCONFIRMED');
      this.logger.debug(`[${sessionId}] About to persist ACP session ID to doc`);
      if (!agentStart?.deferAcpSessionIdPersistence) {
        await sessionDoc.setACPSessionId(acpSessionId as ACPSessionId);
      }
      signal?.throwIfAborted();
      usageState = 'active';
      for (const [usage, accountingId] of pendingUsage) {
        if (usage.sessionId === acpSessionId) {
          this.emit('onUsageUpdate', {
            sessionId,
            acpSessionId: acpSessionId as ACPSessionId,
            usage,
            accountingId,
          });
        }
      }
      pendingUsage.length = 0;
      this.logger.debug(`[${sessionId}] ACP session ID persisted to doc`);
      this.logger.debug(
        `[${sessionId}] ACP session established (acpSessionId=${acpSessionId ?? 'unknown'})`
      );
      this.logger.debug(`[${sessionId}] createSessionInnerWithAgent returning session`);
      return session;
    } catch (error) {
      inAgentRuntimeStage = false;
      if (!launchSettled && !launchAbortController.signal.aborted) {
        launchAbortController.abort(
          error instanceof Error ? error : new Error('Session initialization failed before launch')
        );
      }
      usageState = 'failed';
      pendingUsage.length = 0;
      // Cleanup runs to the end and never replaces the start failure: callers
      // classify that error (auth, resume, transient) to decide what happens next.
      if (session) {
        this.detachSession(session);
        await session.terminate(true).catch((terminateError: unknown) => {
          recordIncompleteStartCleanup(error);
          this.logger.error(
            `[${config.sessionId}] Failed to terminate session after start failure: ${formatErrorWithCauses(terminateError)}`
          );
        });
      }
      await credentials.release().catch((releaseError: unknown) => {
        recordIncompleteStartCleanup(error);
        this.logger.error(
          `[${config.sessionId}] Failed to release credentials after start failure: ${formatErrorWithCauses(releaseError)}`
        );
      });
      throw error;
    } finally {
      signal?.removeEventListener('abort', forwardParentAbort);
    }
  }

  /** Marks the start step that begins now; a failure is reported against it. */
  private reportStartStage(config: SessionConfig, stage: SessionStartStage): void {
    this.logger.debug(`[${config.sessionId}] Session start stage: ${stage}`);
    config.onStartStage?.(stage);
  }

  private async freezeProfile(config: SessionConfig): Promise<void> {
    applyMachineAgentLaunch(this.workspaceDocument.repo, this.machineId, config);
    await freezeSessionProfile(
      { workspaceId: this.workspaceId, machineId: this.machineId },
      config,
      (id) => this.workspaceDocument.getAgentConfigById(id, this.machineId)
    );
  }

  /**
   * Resolve the requester's workspace Git commit identity preference from WorkspaceFlock
   * and fetch their cloud account profile only when needed (custom mode and machine-owner
   * turns with an already-configured local/host Git identity skip the cloud query).
   */
  async resolveGitIdentityOptions(
    requesterUserId: string,
    signal?: AbortSignal,
    sessionId?: SessionId,
    workdir?: string
  ): Promise<GitIdentityOptions> {
    signal?.throwIfAborted();
    const preferMachineIdentity = requesterUserId === this.cloudPort.identity.userId;
    const context = sessionId ?? 'git-identity';

    let preference: MemberGitIdentityPreference | undefined;
    if (typeof this.workspaceDocument?.repo?.openFlockDoc === 'function') {
      preference = await resolveGitIdentityPreferenceLegacy(
        () =>
          readWorkspaceMemberGitIdentity(
            this.workspaceDocument.repo,
            this.workspaceId,
            requesterUserId
          ),
        this.logger,
        context,
        signal
      );
    }
    signal?.throwIfAborted();

    const effectivePreference = preference ?? DEFAULT_MEMBER_GIT_IDENTITY_PREFERENCE;
    if (effectivePreference.mode === 'custom') {
      return { preferMachineIdentity, preference: effectivePreference };
    }
    let probedMachine: MachineGitIdentity | undefined;
    if (preferMachineIdentity && !effectivePreference.overrideMyMachine) {
      const inspected = await inspectMachineGitIdentityAsync(workdir);
      probedMachine = inspected.machine;
      if (inspected.usable) {
        return {
          preferMachineIdentity,
          preference: effectivePreference,
          machine: probedMachine,
        };
      }
    }

    const accountProfile = await this.resolveGitIdentityAccountProfile(
      requesterUserId,
      context,
      signal
    );
    return {
      preferMachineIdentity,
      preference: effectivePreference,
      accountProfile,
      ...(probedMachine ? { machine: probedMachine } : {}),
    };
  }

  private async resolveGitIdentityAccountProfile(
    requesterUserId: string,
    context: string,
    signal?: AbortSignal
  ): Promise<GitIdentityAccountProfile | undefined> {
    const normalizedUserId = requesterUserId.trim();
    if (!normalizedUserId) return undefined;

    const now = this.now();
    const cached = this.gitIdentityProfileCache.get(normalizedUserId);
    if (cached && now < cached.expiresAt) {
      return cached.profile;
    }

    const resolved = await resolveAccountProfileLegacy(
      async () => {
        const profile = await this.cloudPort.access.resolveWorkspaceUser({
          workspaceId: this.workspaceId,
          userId: normalizedUserId,
        });
        if (!profile) return null;
        return {
          name: profile.name,
          email: profile.email,
          githubLogin: profile.githubLogin,
          githubAccountId: profile.githubAccountId,
        };
      },
      this.logger,
      context,
      signal
    );
    if (resolved) {
      this.gitIdentityProfileCache.set(normalizedUserId, {
        profile: resolved,
        expiresAt: this.now() + 5 * 60_000,
      });
      return resolved;
    }
    return cached?.profile;
  }

  private async prepareGitHubRepoSessionConfig(
    config: SessionConfig,
    signal?: AbortSignal
  ): Promise<SessionCredentials> {
    let parentProject: ProjectRef | undefined;
    if (config.parentSessionId && !config.projectRun) {
      const ownerDoc = await this.workspaceDocument.getOrCreateSessionDoc(
        config.parentSessionId ?? config.sessionId
      );
      const ownerMeta = await ownerDoc.getMetaState();
      config.projectRun = ownerMeta?.projectRun;
      parentProject = ownerMeta?.project;
      if (config.projectRun)
        await config.authorizeExecutionInputs?.({ projectRun: config.projectRun });
    }
    const parentProjectKind = parentProject?.kind;
    // Resolve each repository before enrolling a managed credential lease. The same
    // pinned receipt is used by materialization, refresh, PR observation and restore.
    if (config.projectRun) {
      config.onPresencePhase?.('git-clone', encodeProjectPreparationProgress({ step: 'resolve' }));
      let hasManagedMember = false;
      const owner = new WorkspaceGitService({
        workspaceDocument: this.workspaceDocument,
        logger: this.logger,
      });
      await owner.updateProjectRun(config.parentSessionId ?? config.sessionId!, async (run) => {
        await config.authorizeExecutionInputs?.({ projectRun: run });
        let resolved: Awaited<ReturnType<typeof resolveProjectGroupRepositories>>;
        try {
          resolved = await resolveProjectGroupRepositories(run, {
            machineId: this.machineId,
            resolveLocalRoot: (id) => this.resolveLocalProjectRootPath(id),
            listLocalProjects: async () =>
              Object.values(
                await readMachineLocalProjects(
                  this.workspaceDocument.repo,
                  this.workspaceId,
                  this.machineId
                )
              ),
            allowManagedClone: this.cloudPort.githubTokens !== null,
          });
        } catch (error) {
          if (!config.resume || !this.isDegradableResumeFailure(error, signal)) throw error;
          // A resume keeps the recorded receipts and still isolates credentials through the
          // managed broker; workspace preparation reports the unavailable member and degrades.
          this.logger.debug(
            `[${config.sessionId}] Project group repositories unresolved for credentials: ${formatErrorMessage(error)}`
          );
          hasManagedMember = true;
          config.projectRun = run;
          return run;
        }
        for (const [id, target] of resolved) {
          const member = run.members[id as keyof typeof run.members];
          if (!member) throw new Error('Missing resolved project member');
          if (target.repoFullName) member.repoFullName = target.repoFullName;
          if (target.repositoryCheckout) member.repositoryCheckout = target.repositoryCheckout;
          else delete member.repositoryCheckout;
        }
        hasManagedMember = [...resolved.values()].some((target) => target.source.kind === 'github');
        config.projectRun = run;
        return run;
      });
      if (!hasManagedMember) return nativeSessionCredentials;
    } else if (config.project?.kind === 'local') {
      return nativeSessionCredentials;
    } else {
      const effectiveGitLabProject =
        config.project?.kind === 'gitlab'
          ? config.project
          : !config.project && parentProject?.kind === 'gitlab'
            ? parentProject
            : undefined;
      if (effectiveGitLabProject) {
        config.repoId ??= deriveRepoIdFromGitLabRepo(effectiveGitLabProject.remoteRepo);
        const transport = await getDefaultGitHostService().resolveGitLabGitTransport(
          effectiveGitLabProject.remoteRepo
        );
        config.gitlabTransport = transport;
        const overlay = appendGitConfigEnvOverlay(
          { ...process.env, ...config.env },
          transport.configEntries
        );
        config.env = {
          ...config.env,
          ...overlay,
          GIT_TERMINAL_PROMPT: '0',
        };
        return nativeSessionCredentials;
      }
    }

    const githubRepo = config.githubRepo ?? tryDeriveGitHubRepoFromUrl(config.githubRepoUrl);
    if (githubRepo) {
      config.githubRepo = githubRepo;
      if (config.project?.kind === 'github' || !config.project) {
        config.repoId ??= deriveRepoIdFromGitHubRepo(githubRepo);
        config.githubRepoUrl = buildGitHubCloneUrl(githubRepo);
      }
    }
    const isGitHubSession = Boolean(
      config.projectRun ||
      config.project?.kind === 'github' ||
      parentProjectKind === 'github' ||
      githubRepo
    );
    if (!this.githubTokenManager && !this.cloudPort.githubTokens) return nativeSessionCredentials;
    if (!config.sessionId) throw new Error('SessionId is required for GitHub credentials');
    const credentialOwner = await this.resolveGitHubOwner(
      config.sessionId,
      config.resume ? undefined : config.requesterUserId
    );
    const ownerUserId = this.cloudPort.identity.userId ?? undefined;
    // Non-GitHub sessions (e.g. plain chat) on the machine owner's own non-cloud
    // host use native local gh/git directly without installing the managed shim.
    // Non-owners still enroll to isolate machine credentials, and Cloud Machines
    // still enroll because they lack a local user gh login.
    if (
      !isGitHubSession &&
      !this.cloudMachine &&
      ownerUserId !== undefined &&
      credentialOwner === ownerUserId
    ) {
      return createOwnerNativeSessionCredentials(credentialOwner);
    }
    const brokerEnv = await this.ensureGitCredentialBrokerEnv();
    if (!brokerEnv) return nativeSessionCredentials;
    const broker = this.gitCredentialBroker;
    if (!broker) throw new Error('GitHub credential broker is required');
    const credentials = acquireSessionCredentialsLegacy(broker, {
      sessionId: config.sessionId,
      requesterUserId: credentialOwner,
      machineId: this.machineId,
      nativeRepositories: Object.values(config.projectRun?.members ?? {}).flatMap((member) =>
        member.repositoryCheckout?.kind === 'local' && member.src.kind === 'github'
          ? [member.src.repoFullName]
          : member.src.kind === 'local' && member.repoFullName
            ? [member.repoFullName]
            : []
      ),
    });
    if (credentials.mode !== 'managed') throw new Error('Managed credentials are required');
    try {
      const brokerStateFilePath = credentials.lease.stateFilePath;
      if (!brokerStateFilePath) throw new Error('Workspace-scoped GitHub broker is required');
      const sessionEnv: Record<string, string> = { ...config.env };
      clearManagedGhTokenEnv(sessionEnv);
      sessionEnv[LODY_GIT_CRED_CONTEXT_TOKEN_ENV] = credentials.lease.contextToken;
      if (credentials.lease.contextFilePath)
        sessionEnv[LODY_GIT_CRED_CONTEXT_FILE_ENV] = credentials.lease.contextFilePath;
      this.ensureGhShimSessionEnv(sessionEnv);
      if (!credentials.lease.allowLocalAuth)
        applyNonOwnerShellEnv(sessionEnv, brokerStateFilePath, this.logger);
      // Native Git helper adapters keep remote URLs and wire protocols unchanged.
      // Save only caller config; each native attempt removes our SSH normalization.
      sessionEnv.LODY_GIT_LOCAL_CONFIG ??= JSON.stringify(
        Object.fromEntries(
          Object.entries({ ...process.env, ...sessionEnv }).filter(([key]) =>
            /^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/.test(key)
          )
        )
      );
      const localConfig = JSON.parse(sessionEnv.LODY_GIT_LOCAL_CONFIG) as Record<string, string>;
      for (const key of Object.keys(sessionEnv)) {
        if (/^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/.test(key)) delete sessionEnv[key];
      }
      Object.assign(sessionEnv, localConfig);
      // Checkout filters and LFS ask Git for credentials directly, outside HTTP transport.
      const helperPath = getCredentialHelperPath(brokerStateFilePath);
      ensureCredentialHelperAtPath(helperPath);
      const helperValue = buildCredentialHelperValueForPath(helperPath);
      Object.assign(
        sessionEnv,
        appendGitConfigEnvOverlay(sessionEnv, [
          ['url.https://github.com/.insteadOf', 'git@github.com:'],
          ['url.https://github.com/.insteadOf', 'ssh://git@github.com/'],
          ['url.https://github.com/.insteadOf', 'ssh://git@github.com:22/'],
          ['url.https://github.com:443/.insteadOf', 'ssh://git@ssh.github.com:443/'],
          ['credential.https://github.com.helper', ''],
          ['credential.https://github.com.helper', helperValue],
          ['credential.https://github.com.useHttpPath', 'true'],
          ['credential.https://www.github.com.helper', ''],
          ['credential.https://www.github.com.helper', helperValue],
          ['credential.https://www.github.com.useHttpPath', 'true'],
        ])
      );
      sessionEnv.GIT_EXEC_PATH = getGhShimHostBinDir(brokerStateFilePath);
      config.env = {
        ...sessionEnv,
        LODY_GIT_CRED_BROKER_URL: brokerEnv.url,
        LODY_GIT_CRED_BROKER_TOKEN: brokerEnv.token,
        [LODY_GIT_CRED_BROKER_STATE_FILE_ENV]: brokerStateFilePath,
        ...(githubRepo ? { LODY_GITHUB_REPO_FULL_NAME: githubRepo } : {}),
        GIT_TERMINAL_PROMPT: '0',
      };
      return credentials;
    } catch (error) {
      await credentials.release().catch((releaseError: unknown) => {
        recordIncompleteStartCleanup(error);
        this.logger.error(
          `[${config.sessionId}] Failed to release credentials after preparation failure: ${formatErrorWithCauses(releaseError)}`
        );
      });
      throw error;
    }
  }

  private async resolveGitHubOwner(sessionId: SessionId, initialOwner?: string): Promise<string> {
    const record = await this.workspaceDocument.repo.getDocMeta(getSessionRoomId(sessionId));
    const owner = record?.meta?.userId;
    if (typeof owner === 'string' && owner) return owner;
    if (record?.meta || !initialOwner) throw new Error('GitHub session owner is missing');
    // A new session has not published metadata yet; its creator is the owner.
    return initialOwner;
  }

  async validateSessionCredentials(
    session: ISession,
    requesterUserId: string,
    ownerChange?: 'replace-before-prompt'
  ): Promise<void | 'retired'> {
    await session.validateMcpRequester?.(requesterUserId);
    const credentials = session.getGitHubCredentials();
    if (credentials.mode === 'native') {
      if (!credentials.ownerUserId) return;
      const owner = await this.resolveGitHubOwner(
        session.sessionId,
        credentials.ownerUserId === requesterUserId ? requesterUserId : undefined
      );
      if (credentials.ownerUserId !== owner) {
        const replace =
          ownerChange === 'replace-before-prompt' && this.getSession(session.sessionId) === session;
        if (replace) {
          await this.retireSessionForReconfiguration(session);
          return 'retired';
        }
        await session.terminate(true);
        throw new GitCredentialContextError({ message: 'github_owner_changed' });
      }
      return;
    }
    const { lease } = credentials;
    if (
      !lease.active ||
      lease.context.sessionId !== session.sessionId ||
      lease.context.machineId !== this.machineId
    ) {
      throw new GitCredentialContextError({ message: 'github_runtime_context_invalid' });
    }
    const owner = await this.resolveGitHubOwner(
      session.sessionId,
      lease.context.requesterUserId === requesterUserId ? requesterUserId : undefined
    );
    // The runtime may have been retired while trusted metadata was loading.
    if (!lease.active)
      throw new GitCredentialContextError({ message: 'github_runtime_context_released' });
    if (lease.context.requesterUserId !== owner) {
      const replace =
        ownerChange === 'replace-before-prompt' && this.getSession(session.sessionId) === session;
      try {
        lease.revoke();
      } finally {
        if (replace) {
          await this.retireSessionForReconfiguration(session);
        } else {
          await session.terminate(true);
        }
      }
      if (replace) return 'retired';
      throw new GitCredentialContextError({ message: 'github_owner_changed' });
    }
  }

  private ensureGhShimSessionEnv(sessionEnv: Record<string, string>): void {
    const statePath = this.gitCredentialBroker?.getStateFilePath();
    ensureGhShimScript(statePath, this.logger);

    sessionEnv.PATH = prependGhShimBinDirToPath(sessionEnv.PATH ?? process.env.PATH, statePath);

    if (shouldInjectBashEnvForGhShim()) {
      sessionEnv.BASH_ENV = ensureLodyBashEnvForGhShim(sessionEnv.BASH_ENV, statePath);
    }

    if (shouldInjectZdotdirForGhShim()) {
      sessionEnv.ZDOTDIR = ensureLodyZdotdirForGhShim(sessionEnv.ZDOTDIR, statePath);
    }
  }

  private getGitHubTokenManager(): CloudGithubTokenManager | null {
    if (this.githubTokenManager) {
      return this.githubTokenManager;
    }
    if (!this.cloudPort.githubTokens) {
      return null;
    }
    this.githubTokenManager = this.cloudPort.githubTokens.createTokenManager(this.workspaceId);
    return this.githubTokenManager;
  }

  private async ensureGitCredentialBrokerEnv(): Promise<{
    url: string;
    port: number;
    token: string;
  } | null> {
    const tokenManager = this.getGitHubTokenManager();
    if (!tokenManager) {
      return null;
    }
    if (!this.gitCredentialBroker) {
      const pullRequestLinks = createSessionPullRequestLinks({
        store: this.workspaceDocument.repo,
        machineId: this.machineId,
      });
      this.gitCredentialBroker = new GitCredentialBroker({
        tokenManager,
        workspaceId: this.workspaceId,
        logger: this.logger,
        ownerUserId: this.cloudPort.identity.userId ?? undefined,
        // The broker's own workspace and this machine: a context token from
        // another workspace never resolves here.
        reportPullRequest: async (context, url) => {
          if (context.machineId !== this.machineId)
            return { linked: false, reason: 'not_this_machine' };
          const result = await pullRequestLinks.link(context.sessionId, url, 'shim');
          this.logger.debug(
            `[Lody GitHub] PR report for session ${context.sessionId}: ${result.linked ? 'linked' : 'reason' in result ? result.reason : 'unlinked'}`
          );
          return result;
        },
      });
    }
    try {
      return await this.gitCredentialBroker.ensureStarted();
    } catch (error) {
      const code =
        error instanceof Error && 'code' in error ? String(error.code) : 'broker_start_failed';
      this.logger.warn(
        `[Lody GitHub] broker unavailable (${code}); continuing with eligible local credentials`
      );
      // The trusted owner snapshot remains usable independently of token service.
      return { url: '', port: 0, token: '' };
    }
  }

  /**
   * Broker coordinates for host-side git run on behalf of THIS workspace.
   *
   * Host git must be handed these explicitly. `GitCredentialBroker.ensureStarted()`
   * publishes `LODY_GIT_CRED_BROKER_*` into the process environment, and a fleet
   * process runs one broker per workspace, so the ambient value belongs to whichever
   * workspace started or recovered its broker last — not to this session.
   *
   * Only GitHub sources need it; local worktree sources never authenticate to a
   * remote, and asking for it would start a broker they do not use.
   */
  private async resolveHostGitBrokerAuth(
    source: WorktreeManagerSource | undefined,
    config: SessionConfig,
    credentials: SessionCredentials
  ): Promise<GitCredentialBrokerAuth | undefined> {
    if (source && source.kind !== 'github') {
      return undefined;
    }
    if (credentials.mode === 'native') return undefined;
    if (!credentials.lease.active)
      throw new GitCredentialContextError({ message: 'github_runtime_context_released' });
    const brokerEnv = await this.ensureGitCredentialBrokerEnv();
    if (!brokerEnv)
      throw new GitCredentialContextError({ message: 'github_runtime_broker_missing' });
    const contextToken = credentials.lease.contextToken;
    if (!contextToken) {
      throw new Error(
        'GitHub worktree preparation is missing its requester credential context; no GitHub operation was attempted.'
      );
    }
    return {
      workspaceId: this.workspaceId,
      allowLocalAuth: credentials.lease.allowLocalAuth,
      url: brokerEnv.url,
      token: brokerEnv.token,
      contextToken,
      stateFilePath: this.gitCredentialBroker?.getStateFilePath(),
      transportEnv: Object.fromEntries(
        Object.entries(config.env ?? {}).filter(
          ([key]) =>
            key === 'PATH' ||
            key === 'GIT_EXEC_PATH' ||
            key === 'BASH_ENV' ||
            key === 'ZDOTDIR' ||
            key === 'LODY_GIT_LOCAL_CONFIG' ||
            /^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/.test(key)
        )
      ),
    };
  }

  private async resolveSharedWorkdir(
    config: SessionConfig,
    repoId: RepoId | undefined,
    credentials: SessionCredentials
  ): Promise<string | undefined> {
    if (!config.parentSessionId) {
      return config.workdir;
    }

    const parentSession = this.sessions.get(config.parentSessionId);
    if (parentSession) {
      const parentWorkdir = parentSession.getWorkdir();
      return parentWorkdir;
    }

    const parentSessionDoc = await this.workspaceDocument.getOrCreateSessionDoc(
      config.parentSessionId
    );
    const parentMeta = await parentSessionDoc.getMetaState();
    const parentProject = parentMeta?.project ?? config.project;
    await config.authorizeExecutionInputs?.({ project: parentProject });
    const localParentWorktreeSource = this.resolveLocalWorktreeSource(
      parentProject,
      config.workdir
    );
    if (parentMeta?.isWorktree && parentProject?.kind === 'local' && localParentWorktreeSource) {
      const worktreeManager = getWorktreeManager({
        repoId: localParentWorktreeSource.repoId,
        source: {
          kind: 'local-shared',
          originalRootPath: localParentWorktreeSource.originalRootPath,
        },
        logger: this.logger,
      });
      if (
        !worktreeManager.hasWorktree(config.parentSessionId) ||
        worktreeManager.hasPendingReclaim(config.parentSessionId)
      ) {
        config.onPresencePhase?.('git-clone', 'Preparing worktree');
        this.logger.debug(
          `[${config.sessionId}] Shared local parent worktree missing for ${config.parentSessionId}; creating it now`
        );
        await worktreeManager.ensureRepo();
        let sharedBaseRef: string;
        try {
          sharedBaseRef = await this.resolveLocalWorktreeBaseRef({
            project: parentProject,
            originalRootPath: localParentWorktreeSource.originalRootPath,
            storedBaseBranch: parentMeta?.baseBranch,
            fallbackBranch: config.branch,
          });
        } catch (error) {
          const legacyBase = parentMeta?.baseBranch?.trim();
          if (
            legacyBase &&
            legacyBase === parentProject.branch?.trim() &&
            parentMeta?.branchName?.trim() &&
            formatErrorMessage(error).includes('Local project branch not found:')
          ) {
            // Old worktree metadata may only contain the raw selector. If its
            // base disappeared, WorktreeManager can still restore the exact
            // recorded session branch before it needs to resolve that base.
            // Ambiguous selectors continue to fail closed above.
            sharedBaseRef = legacyBase;
          } else {
            throw error;
          }
        }
        if (parentMeta?.baseBranch !== sharedBaseRef) {
          await parentSessionDoc.setBaseBranch(sharedBaseRef);
          await this.workspaceDocument.persistPendingChanges('session-local-base-ref');
        }
        const sharedWorktree = await worktreeManager.createWorktree(
          config.parentSessionId,
          sharedBaseRef,
          parentMeta?.branchName?.trim() || undefined
        );
        if (sharedWorktree.localBase) {
          if (sharedWorktree.localBase.baseRef !== sharedBaseRef) {
            await parentSessionDoc.setBaseBranch(sharedWorktree.localBase.baseRef);
            await this.workspaceDocument.persistPendingChanges('session-local-base-ref');
          }
          this.reportLocalWorktreeBase(config.sessionId!, sharedWorktree.localBase);
        }
        await parentSessionDoc.setBranchName(sharedWorktree.branch);
        await parentSessionDoc.setIsWorktree(true);
        return sharedWorktree.hostPath;
      }
      const parentWorktreePath = worktreeManager.getWorktreeHostPath(config.parentSessionId);
      return parentWorktreePath;
    }

    if (config.workdir) {
      return config.workdir;
    }

    if (!parentProject) {
      const parentWorkdir = ensureDefaultSessionWorkdir(config.parentSessionId);
      return parentWorkdir;
    }

    let targetRepoId: RepoId | undefined;
    let worktreeManager: ReturnType<typeof getWorktreeManager>;
    let resolveAuth: () => Promise<WorktreeGitAuth | undefined>;

    if (parentProject.kind === 'gitlab') {
      targetRepoId = repoId ?? deriveRepoIdFromGitLabRepo(parentProject.remoteRepo);
      const transport =
        config.gitlabTransport ??
        (await getDefaultGitHostService().resolveGitLabGitTransport(parentProject.remoteRepo));
      worktreeManager = getWorktreeManager({
        repoId: targetRepoId,
        source: { kind: 'gitlab', repoUrl: transport.cloneUrl },
        logger: this.logger,
      });
      resolveAuth = async () => ({ kind: 'gitlab-config', configEntries: transport.configEntries });
    } else {
      if (!repoId || !config.githubRepoUrl) {
        return undefined;
      }
      const githubRepoUrl = config.githubRepoUrl;
      targetRepoId = repoId;
      worktreeManager = getWorktreeManager({
        repoId: targetRepoId,
        repoUrl: githubRepoUrl,
        logger: this.logger,
      });
      resolveAuth = async () => {
        const brokerAuth = await this.resolveHostGitBrokerAuth(
          { kind: 'github', repoUrl: githubRepoUrl },
          config,
          credentials
        );
        return brokerAuth ? { kind: 'github-broker', broker: brokerAuth } : undefined;
      };
    }

    if (
      !worktreeManager.hasWorktree(config.parentSessionId) ||
      worktreeManager.hasPendingReclaim(config.parentSessionId)
    ) {
      config.onPresencePhase?.('git-clone', 'Cloning repository');
      this.logger.debug(
        `[${config.sessionId}] Shared parent worktree missing for ${config.parentSessionId}; creating it now`
      );
      const sharedWorktree = await worktreeManager.createWorktree(
        config.parentSessionId,
        parentMeta?.baseBranch?.trim() || config.branch,
        parentMeta?.branchName?.trim() || undefined,
        undefined,
        await resolveAuth()
      );
      await parentSessionDoc.setBranchName(sharedWorktree.branch);
      await parentSessionDoc.setIsWorktree(true);
      return sharedWorktree.hostPath;
    }

    return worktreeManager.getWorktreeHostPath(config.parentSessionId);
  }

  /** Records the conversation notice for a fresh local worktree whose base differs. */
  private reportLocalWorktreeBase(sessionId: SessionId, localBase: LocalProjectWorktreeBase): void {
    const notice = describeLocalWorktreeBaseRefresh(localBase);
    if (notice) this.emit('onAgentWarning', sessionId, notice);
  }

  private resolveLocalWorktreeSource(
    project: SessionConfig['project'],
    workdir: string | undefined
  ): { repoId: RepoId; originalRootPath: string } | null {
    if (project?.kind !== 'local' || project.useWorktree !== true || !workdir) {
      return null;
    }
    const originalRootPath = localProjectsLegacy.normalizeLocalProjectRootPath(workdir);
    return {
      repoId: deriveRepoIdFromLocalProjectPath(originalRootPath),
      originalRootPath,
    };
  }

  private resolveSessionWorktreeTarget(config: SessionConfig): SessionWorktreeTarget | null {
    if (config.parentSessionId || config.projectRun) return null;
    const localSource = this.resolveLocalWorktreeSource(config.project, config.workdir);
    const repoId =
      localSource?.repoId ??
      config.repoId ??
      (config.project?.kind === 'gitlab'
        ? deriveRepoIdFromGitLabRepo(config.project.remoteRepo)
        : undefined);
    if (!repoId) return null;
    const source: WorktreeManagerSource = localSource
      ? {
          kind: 'local-shared',
          originalRootPath: localSource.originalRootPath,
        }
      : config.project?.kind === 'gitlab'
        ? {
            kind: 'gitlab',
            repoUrl: config.gitlabTransport?.cloneUrl,
          }
        : {
            kind: 'github',
            repoUrl: config.githubRepoUrl,
          };
    const managerConfig: Omit<WorktreeManagerConfig, 'logger'> = { repoId, source };
    return {
      managerConfig,
      manager: getWorktreeManager({ ...managerConfig, logger: this.logger }),
    };
  }

  private async resolveLocalWorktreeBaseRef(options: {
    project: Extract<ProjectRef, { kind: 'local' }>;
    originalRootPath: string;
    storedBaseBranch: string | undefined;
    fallbackBranch: string | undefined;
  }): Promise<string> {
    // Older session metadata stored a bare branch name directly in baseBranch,
    // which was handed to `git worktree add` and therefore meant the local
    // branch whenever one existed. Worktree mode never checks out a remote
    // tracking branch in the project root, so the legacy resolver keeps that
    // local-first precedence here instead of recovering an upstream.
    const selector = options.project.branch?.trim();
    const storedBaseBranch = options.storedBaseBranch?.trim();
    const fallbackBranch = options.fallbackBranch?.trim();

    if (!selector) {
      const existingRef = storedBaseBranch || fallbackBranch;
      if (!existingRef) throw new Error('Local project branch is required');
      return (
        await (existingRef.startsWith('refs/')
          ? localProjectsLegacy.parseLocalProjectBranchRefAtRootPath(
              options.originalRootPath,
              existingRef
            )
          : localProjectsLegacy.resolveLocalProjectLegacyBaseBranchAtRootPath(
              options.originalRootPath,
              existingRef,
              {
                useWorktree: true,
              }
            ))
      ).refName;
    }
    if (storedBaseBranch && storedBaseBranch !== selector) {
      return (
        await localProjectsLegacy.parseLocalProjectBranchRefAtRootPath(
          options.originalRootPath,
          storedBaseBranch
        )
      ).refName;
    }

    return (
      await localProjectsLegacy.resolveLocalProjectLegacyBaseBranchAtRootPath(
        options.originalRootPath,
        selector,
        {
          useWorktree: true,
        }
      )
    ).refName;
  }

  private mayRunSharedExecution(item: ExecutionApprovalItem): boolean {
    return mayRunShared(getMachineAgentStore(this.workspaceDocument.repo, this.machineId), item);
  }

  private approvedSharedScript(config: SessionConfig, script: WorktreeSetupScriptConfig | null) {
    if (!script) return script;
    const item = scriptApprovalItem('setup', config.githubRepo ?? '', script);
    if (this.mayRunSharedExecution(item)) return script;
    if (config.sessionId)
      this.emit('onAgentWarning', config.sessionId, {
        source: 'executionNeedsApproval',
        message: needsOwnerApproval(item),
      });
    return null;
  }

  private async resolveWorktreeSetupConfig(config: SessionConfig) {
    if (config.project?.kind === 'local' && config.project.useWorktree === true) {
      return await readLocalProjectWorktreeSetup(config.project.localProjectId);
    }
    if (config.project?.kind === 'github') {
      return this.approvedSharedScript(
        config,
        config.worktreeSetup ??
          (
            await resolveGitHubRepoWorktreeConfig({
              token: this.token,
              workspaceId: this.workspaceId,
              repoFullName: config.githubRepo,
              logger: this.logger,
            })
          )?.worktreeSetup ??
          null
      );
    }
    return null;
  }

  /**
   * Resuming an existing conversation never stops on its repositories: a failed checkout,
   * branch restore, submodule or setup script, or a last directory that no longer exists,
   * becomes a warning, and the agent continues in a directory this conversation verifiably
   * owned (or its own default directory). Authorization, cancellation and temporary OS
   * exhaustion still fail the start.
   */
  private async prepareSessionWorkdir(
    config: SessionConfig,
    credentials: SessionCredentials = nativeSessionCredentials,
    signal?: AbortSignal
  ): Promise<{ workdir: string | undefined; branchName?: string }> {
    if (!config.resume) return await this.prepareSessionWorkdirStrict(config, credentials, signal);
    const authorize = config.authorizeExecutionInputs;
    const authorizationFailures = new Set<unknown>();
    if (authorize)
      config.authorizeExecutionInputs = async (input) => {
        try {
          await authorize(input);
        } catch (error) {
          authorizationFailures.add(error);
          throw error;
        }
      };
    let failure: unknown;
    try {
      const prepared = await this.prepareSessionWorkdirStrict(config, credentials, signal);
      if (!prepared.workdir && config.project?.kind === 'local' && !config.projectRun)
        failure = new Error(
          `Local project not found in workspace: ${config.project.localProjectId}`
        );
      else if (
        !prepared.workdir ||
        fs.statSync(prepared.workdir, { throwIfNoEntry: false })?.isDirectory()
      )
        return prepared;
      else failure = new Error(`Working directory no longer exists: ${prepared.workdir}`);
    } catch (error) {
      if (authorizationFailures.has(error) || !this.isDegradableResumeFailure(error, signal))
        throw error;
      failure = error;
    } finally {
      if (authorize) config.authorizeExecutionInputs = authorize;
    }
    // A reclaimed worktree still exists as its branch and kept files; running the
    // agent in another directory would act on the wrong files.
    if (this.isReclaimedWorktreeOwner(config)) {
      throw new Error(
        `Could not recreate this conversation's reclaimed workspace: ${formatErrorMessage(failure)}`,
        { cause: failure }
      );
    }
    const workdir = await this.findResumeFallbackWorkdir(config);
    this.logger.warn(
      `[${config.sessionId}] Resuming without completing workspace preparation (workdir=${workdir ?? 'default'}): ${formatErrorWithCauses(failure)}`
    );
    this.emit('onAgentWarning', config.sessionId!, {
      source: SESSION_WORKSPACE_RESUME_WARNING_SOURCE,
      message: formatErrorMessage(failure),
    });
    return { workdir };
  }

  /**
   * Reruns setup after artifact cleanup or a reclaim, then clears the marker asking for it.
   * The root and its child Tabs share the directory, so runs queue and a run that finds the
   * marker already cleared has nothing left to do.
   */
  private async rerunWorktreeSetup(
    sessionId: SessionId,
    workdir: string,
    runSetup: () => Promise<void>
  ): Promise<void> {
    const previous = this.worktreeSetupReruns.get(workdir);
    const run = (async () => {
      await previous?.catch(() => undefined);
      if (!hasWorktreeArtifactsCleaned(workdir)) return;
      const { replaced, setAsideDir } = await runSetupKeepingLocalFiles(
        workdir,
        Date.now(),
        runSetup
      );
      if (replaced.length > 0) {
        this.logger.info(
          `[${sessionId}] Kept ${replaced.length} local file(s) over versions written while worktree setup ran; those are in ${setAsideDir}`
        );
      }
      await clearWorktreeArtifactsCleaned(workdir);
    })();
    this.worktreeSetupReruns.set(workdir, run);
    try {
      await run;
    } finally {
      if (this.worktreeSetupReruns.get(workdir) === run) this.worktreeSetupReruns.delete(workdir);
    }
  }

  private isReclaimedWorktreeOwner(config: SessionConfig): boolean {
    const ownerId = config.parentSessionId ?? config.sessionId;
    if (!ownerId || config.projectRun) return false;
    try {
      return (
        this.resolveSessionWorktreeTarget({
          ...config,
          parentSessionId: undefined,
        })?.manager.hasPendingReclaim(ownerId) === true
      );
    } catch {
      return false;
    }
  }

  /** Temporary OS exhaustion keeps its own bounded start retry; cancellation stays fatal. */
  private isDegradableResumeFailure(error: unknown, signal: AbortSignal | undefined): boolean {
    return !signal?.aborted && !isTransientSessionStartError(error);
  }

  /**
   * A directory this conversation verifiably worked in. Lody-managed directories must
   * still resolve inside their storage root; the user's own project directory is used only
   * by a conversation that worked there directly, never by a worktree conversation.
   */
  private async findResumeFallbackWorkdir(config: SessionConfig): Promise<string | undefined> {
    const ownerId = config.parentSessionId ?? config.sessionId!;
    const isDirectory = (directory: string | null | undefined) =>
      Boolean(directory && fs.statSync(directory, { throwIfNoEntry: false })?.isDirectory());
    try {
      if (config.projectRun) {
        const root = await containedProjectGroupWorkdir(config.projectRun, ownerId);
        return root && isDirectory(root) ? root : undefined;
      }
      const ownerMeta = await (
        await this.workspaceDocument.getOrCreateSessionDoc(ownerId)
      ).getMetaState();
      const worktreeSession =
        ownerMeta?.isWorktree === true ||
        config.project?.kind !== 'local' ||
        config.project.useWorktree === true;
      if (!worktreeSession) return isDirectory(config.workdir) ? config.workdir : undefined;
      const manager = this.resolveSessionWorktreeTarget({
        ...config,
        parentSessionId: undefined,
      })?.manager;
      if (!manager) return undefined;
      // Like Project groups, the worktree must resolve to exactly its own managed path.
      const expected = manager.getWorktreeHostPath(ownerId);
      const worktree = await fs.promises.realpath(expected).catch(() => null);
      const reposRoot = await fs.promises.realpath(path.join(getLodyDataDir(), 'repos'));
      const relative = path.relative(reposRoot, expected);
      return worktree &&
        isDirectory(worktree) &&
        !relative.startsWith('..') &&
        path.relative(reposRoot, worktree) === relative
        ? worktree
        : undefined;
    } catch (error) {
      this.logger.debug(
        `[${config.sessionId}] No verified directory to resume in: ${formatErrorMessage(error)}`
      );
      return undefined;
    }
  }

  private async prepareSessionWorkdirStrict(
    config: SessionConfig,
    credentials: SessionCredentials = nativeSessionCredentials,
    signal?: AbortSignal
  ): Promise<{ workdir: string | undefined; branchName?: string }> {
    let workdir: string | undefined = config.workdir;
    let branchName: string | undefined;
    const repoId = config.repoId;
    this.reportStartStage(config, 'workdir');
    const sessionDoc = await this.workspaceDocument.getOrCreateSessionDoc(config.sessionId!);
    const sessionMeta = await sessionDoc.getMetaState();
    config.agentRoleId = sessionMeta?.agentRoleId;
    config.openedBySessionId = sessionMeta?.openedBySessionId;
    const ownerDoc = config.parentSessionId
      ? await this.workspaceDocument.getOrCreateSessionDoc(config.parentSessionId)
      : sessionDoc;
    const ownerMeta = config.parentSessionId ? await ownerDoc.getMetaState() : sessionMeta;
    config.projectRun = ownerMeta?.projectRun ?? config.projectRun;
    if (config.projectRun)
      await config.authorizeExecutionInputs?.({ projectRun: config.projectRun });
    if (config.githubRepo && !config.projectRun && !config.deferWorktreeMetaPersistence)
      await sessionDoc.setRepoFullName(config.githubRepo);

    if (config.projectRun) {
      const prepared = await materializeProjectGroup({
        onProgress: (detail) => config.onPresencePhase?.('git-clone', detail),
        onAgentWarning: (warning) => this.emit('onAgentWarning', config.sessionId!, warning),
        sessionId: config.parentSessionId ?? config.sessionId!,
        machineId: this.machineId,
        workspaceDocument: this.workspaceDocument,
        logger: this.logger,
        resolveLocalRoot: (id) => this.resolveLocalProjectRootPath(id),
        listLocalProjects: async () =>
          Object.values(
            await readMachineLocalProjects(
              this.workspaceDocument.repo,
              this.workspaceId,
              this.machineId
            )
          ),
        allowManagedClone: this.cloudPort.githubTokens !== null,
        authorizeRun: async (run) => {
          await config.authorizeExecutionInputs?.({ projectRun: run });
        },
        brokerAuth: (source) => this.resolveHostGitBrokerAuth(source, config, credentials),
        setup: async (member, memberWorkdir) => {
          const localProjectId =
            member.src.kind === 'local'
              ? member.src.localProjectId
              : member.repositoryCheckout?.kind === 'local'
                ? member.repositoryCheckout.localProjectId
                : undefined;
          const memberConfig: SessionConfig = {
            ...config,
            project:
              member.src.kind === 'github' && !localProjectId
                ? { kind: 'github', repoFullName: member.src.repoFullName, branch: member.base }
                : {
                    kind: 'local',
                    localProjectId: localProjectId!,
                    branch: member.base,
                    useWorktree: true,
                  },
            githubRepo: member.src.kind === 'github' ? member.src.repoFullName : undefined,
          };
          await runWorktreeSetup({
            config: await this.resolveWorktreeSetupConfig(memberConfig),
            sessionId: config.parentSessionId ?? config.sessionId!,
            workspaceId: config.workspaceId,
            workdir: memberWorkdir,
            branch: member.branch!,
            repoFullName: memberConfig.githubRepo,
            localProjectId,
            logger: this.logger,
            events: createWorktreeScriptHistoryRecorder({
              sessionDoc: ownerDoc,
              sessionId: config.parentSessionId ?? config.sessionId!,
              phase: 'setup',
              logger: this.logger,
              backend: await createSessionBackend(ownerDoc),
              insertBeforeEntryId: config.worktreeScriptHistoryInsertBeforeEntryId,
            }),
          });
        },
      });
      workdir = prepared.workdir;
      config.projectRun = prepared.run;
    } else workdir = await this.resolveSharedWorkdir(config, repoId, credentials);
    const worktreeTarget = config.projectRun ? null : this.resolveSessionWorktreeTarget(config);

    // Child sessions reuse the parent's workdir — skip worktree creation
    if (worktreeTarget) {
      const worktreeManager = worktreeTarget.manager;
      this.reportStartStage(config, 'worktree');
      this.logger.debug(
        `[${config.sessionId}] Preparing worktree (repoId=${worktreeTarget.managerConfig.repoId} sessionId=${config.sessionId}) in host`
      );
      const worktreeAlreadyExisted = worktreeManager.hasWorktree(config.sessionId!);
      if (!worktreeAlreadyExisted) {
        config.onPresencePhase?.(
          'git-clone',
          worktreeTarget.managerConfig.source?.kind === 'github' ||
            worktreeTarget.managerConfig.source?.kind === 'gitlab' ||
            Boolean(config.githubRepo)
            ? 'Cloning repository'
            : 'Preparing worktree'
        );
      }
      const worktreeAuth =
        worktreeTarget.managerConfig.source?.kind === 'gitlab'
          ? config.gitlabTransport
            ? ({
                kind: 'gitlab-config',
                configEntries: config.gitlabTransport.configEntries,
              } as const)
            : undefined
          : await this.resolveHostGitBrokerAuth(
              worktreeTarget.managerConfig.source,
              config,
              credentials
            ).then((broker) => (broker ? ({ kind: 'github-broker', broker } as const) : undefined));
      const worktreeInfo = await worktreeManager.createWorktree(
        config.sessionId!,
        config.branch,
        config.restoreBranchName,
        config.worktreeStartPoint,
        worktreeAuth
      );
      branchName = worktreeInfo.branch;
      if (!config.deferWorktreeMetaPersistence) {
        await sessionDoc.setBranchName(worktreeInfo.branch);
        await sessionDoc.setIsWorktree(true);
        if (worktreeInfo.localBase && worktreeInfo.localBase.baseRef !== config.branch)
          await sessionDoc.setBaseBranch(worktreeInfo.localBase.baseRef);
      }
      if (worktreeInfo.localBase)
        this.reportLocalWorktreeBase(config.sessionId!, worktreeInfo.localBase);
      workdir = worktreeInfo.hostPath;
      this.logger.debug(`[${config.sessionId}] Using worktree as workdir: ${workdir}`);
      this.logger.debug(
        `[${config.sessionId}] Worktree details (branch=${worktreeInfo.branch} head=${worktreeInfo.headSha ?? 'unknown'}): host=${worktreeInfo.hostPath}`
      );
      const artifactsWereCleaned = hasWorktreeArtifactsCleaned(workdir);
      if (config.resume && worktreeAlreadyExisted && !artifactsWereCleaned) {
        this.logger.debug(
          `[${config.sessionId}] Skipping worktree setup for restored session because the worktree already exists`
        );
      } else {
        const setupHistory = createWorktreeScriptHistoryRecorder({
          sessionDoc,
          sessionId: config.sessionId!,
          phase: 'setup',
          logger: this.logger,
          backend: await createSessionBackend(sessionDoc),
          insertBeforeEntryId: config.worktreeScriptHistoryInsertBeforeEntryId,
        });
        const setupOptions: Parameters<typeof runWorktreeSetup>[0] = {
          config: await this.resolveWorktreeSetupConfig(config),
          sessionId: config.sessionId!,
          workspaceId: config.workspaceId,
          workdir,
          branch: worktreeInfo.branch,
          repoFullName: config.githubRepo,
          localProjectId:
            config.project?.kind === 'local' ? config.project.localProjectId : undefined,
          logger: this.logger,
          events: {
            // Only a script that actually starts makes this start unsafe to repeat.
            onStart: async (event) => {
              this.reportStartStage(config, 'worktree-setup');
              config.onPresencePhase?.('git-clone', 'Running worktree setup');
              await setupHistory.onStart?.(event);
            },
            onStepStart: (event) => setupHistory.onStepStart?.(event),
            onOutput: (event) => setupHistory.onOutput?.(event),
            onStepEnd: (event) => setupHistory.onStepEnd?.(event),
            onEnd: (event) => setupHistory.onEnd?.(event),
          },
        };
        if (artifactsWereCleaned) {
          await this.rerunWorktreeSetup(config.sessionId!, workdir, () =>
            runWorktreeSetup(setupOptions)
          );
        } else {
          await runWorktreeSetup(setupOptions);
        }
      }
    } else if (config.parentSessionId) {
      const parentSessionDoc = await this.workspaceDocument.getOrCreateSessionDoc(
        config.parentSessionId
      );
      const parentMeta = await parentSessionDoc.getMetaState();
      if (parentMeta?.isWorktree) {
        await sessionDoc.setIsWorktree(true);
        if (workdir && hasWorktreeArtifactsCleaned(workdir)) {
          const setupHistory = createWorktreeScriptHistoryRecorder({
            sessionDoc,
            sessionId: config.sessionId!,
            phase: 'setup',
            logger: this.logger,
            backend: await createSessionBackend(sessionDoc),
            insertBeforeEntryId: config.worktreeScriptHistoryInsertBeforeEntryId,
          });
          const setupOptions: Parameters<typeof runWorktreeSetup>[0] = {
            config: await this.resolveWorktreeSetupConfig(config),
            sessionId: config.sessionId!,
            workspaceId: config.workspaceId,
            workdir,
            branch: parentMeta.branchName?.trim() ?? config.branch ?? '',
            repoFullName: config.githubRepo,
            localProjectId:
              config.project?.kind === 'local' ? config.project.localProjectId : undefined,
            logger: this.logger,
            events: {
              onStart: async (event) => {
                this.reportStartStage(config, 'worktree-setup');
                await setupHistory.onStart?.(event);
              },
              onStepStart: (event) => setupHistory.onStepStart?.(event),
              onOutput: (event) => setupHistory.onOutput?.(event),
              onStepEnd: (event) => setupHistory.onStepEnd?.(event),
              onEnd: (event) => setupHistory.onEnd?.(event),
            },
          };
          await this.rerunWorktreeSetup(config.sessionId!, workdir, () =>
            runWorktreeSetup(setupOptions)
          );
        }
      }
      this.logger.debug(
        `[${config.sessionId}] Child session of ${config.parentSessionId}, skipping worktree creation (workdir=${workdir})`
      );
    }

    signal?.throwIfAborted();
    return { workdir, ...(branchName ? { branchName } : {}) };
  }

  private async createSessionInner(
    config: SessionConfig,
    credentials: SessionCredentials = nativeSessionCredentials,
    signal?: AbortSignal
  ): Promise<Session> {
    const { workdir } = await this.prepareSessionWorkdir(config, credentials, signal);
    this.reportStartStage(config, 'sandbox');
    const sandbox = await this.sessionSandboxFactory(config.sessionId!);
    this.logger.debug(`[${config.sessionId}] Session sandbox: ${sandbox.description}`);
    const session = new Session(config, this.logger, workdir, sandbox, credentials);
    if (signal?.aborted) {
      await session.terminate(true).catch((terminateError: unknown) => {
        recordIncompleteStartCleanup(signal.reason);
        this.logger.error(
          `[${config.sessionId}] Failed to terminate aborted session before registration: ${formatErrorWithCauses(terminateError)}`
        );
      });
      signal.throwIfAborted();
    }
    this.registerSessionEvents(session);
    this.sessions.set(config.sessionId!, session);
    try {
      await this.rebalanceSessionSandboxes();
      return session;
    } catch (error) {
      this.detachSession(session);
      await session.terminate(true).catch((terminateError: unknown) => {
        recordIncompleteStartCleanup(error);
        this.logger.error(
          `[${config.sessionId}] Failed to terminate session after sandbox rebalance failure: ${formatErrorWithCauses(terminateError)}`
        );
      });
      throw error;
    }
  }

  /** Only the CLI account's own turns may read the daemon environment into MCP connections. */
  private mcpEnvironmentFor(requesterUserId: string | undefined) {
    return requesterUserId === this.cloudPort.identity.userId ? process.env : {};
  }

  /** Local credentials reach only the CLI account's own mounts, so only its turns observe their revisions. */
  private mcpAuthRevisionFor(requesterUserId: string | undefined) {
    return requesterUserId === this.cloudPort.identity.userId
      ? (serverId: string) => this.mcpAuthentication.getAuthRevision(serverId)
      : undefined;
  }

  /** What a fresh ACP start would mount now; `undefined` when the catalog is unreadable. */
  readMcpConfigurationFingerprint(
    selectedIds: readonly McpServerId[],
    requesterUserId: string | undefined
  ): Promise<string | undefined> {
    return readSessionMcpConfigFingerprint({
      repo: this.workspaceDocument.repo,
      workspaceId: this.workspaceId,
      selectedIds,
      env: this.mcpEnvironmentFor(requesterUserId),
      mayRunStdio: (entry) => this.mayRunSharedExecution(stdioApprovalItem(entry)!),
    });
  }

  readMcpAuthRevisions(
    selectedIds: readonly McpServerId[],
    requesterUserId: string | undefined
  ): Record<string, number> {
    return readSessionMcpAuthRevisions(selectedIds, this.mcpAuthRevisionFor(requesterUserId));
  }

  /** Retire an instance between prompts without ending its execution owner's turn. */
  async retireSessionForReconfiguration(session: ISession): Promise<void> {
    const current = this.sessions.get(session.sessionId);
    if (!current || current !== session) throw new Error('Session changed before reconfiguration');
    // Suppress agent-death events for the continuing turn. Keep custody of the
    // exact instance until physical retirement succeeds, including on failure.
    this.sessionEventDetachers.get(session)?.();
    this.sessionEventDetachers.delete(session);
    try {
      await session.terminate(true);
    } catch (error) {
      if (
        this.sessions.get(session.sessionId) === current &&
        !this.sessionEventDetachers.has(current)
      )
        this.registerSessionEvents(current);
      throw error;
    }
    this.detachSession(session);
  }

  async terminateSession(sessionId: SessionId, force: boolean = false): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      this.logger.debug(`Session ${sessionId} not found`);
      return;
    }

    await session.terminate(force);
    this.logger.debug(`[${sessionId}] Session terminated`);
  }

  async cleanUp(options: { keepWorkspaceDocumentOpen?: boolean } = {}) {
    const failures: unknown[] = [];
    const attempt = async (step: () => Promise<unknown>) => {
      try {
        await step();
      } catch (error) {
        failures.push(error);
      }
    };
    // Archive transitions record failures before MessageHandler's final flush.
    await Promise.all([
      attempt(() => this.cleanupSessions()),
      attempt(() => this.joinArchiveTransitions()),
    ]);
    // MessageHandler drains final callbacks between these two cleanup phases.
    if (!options.keepWorkspaceDocumentOpen) {
      await attempt(() => this.mcpAuthentication.close());
      await attempt(() => this.workspaceDocument.cleanUp());
      await attempt(async () => {
        await this.gitCredentialBroker?.shutdown();
        this.gitCredentialBroker = null;
      });
      await attempt(async () => {
        await this.githubTokenManager?.shutdown();
        this.githubTokenManager = null;
      });
    }
    if (failures.length) throw new AggregateError(failures, 'Session manager cleanup failed');
  }

  private async cleanupSessions(): Promise<void> {
    this.logger.debug('Cleaning up all sessions...');

    const sessions = Array.from(this.sessions.values());
    const outcomes = await Promise.allSettled(sessions.map((session) => session.terminate(true)));
    const failures: unknown[] = [];
    outcomes.forEach((outcome, index) => {
      const session = sessions[index]!;
      if (outcome.status === 'fulfilled') {
        if (this.sessions.get(session.sessionId) === session)
          this.sessions.delete(session.sessionId);
      } else failures.push(outcome.reason);
    });
    if (failures.length)
      throw new AggregateError(failures, 'Session cleanup retains unreleased resources');
  }

  hasSession(sessionId: SessionId): boolean {
    return this.sessions.has(sessionId);
  }

  isWorktreeSessionBusy(rootSessionId: SessionId): boolean {
    if (
      this.isArchiveInFlight(rootSessionId) ||
      this.sessions.has(rootSessionId) ||
      this.pendingSessionCreates.has(rootSessionId) ||
      this.pendingTerminationPromises.has(rootSessionId)
    ) {
      return true;
    }
    if (this.getActiveChildSessionIds(rootSessionId).length > 0) {
      return true;
    }
    for (const parentId of this.pendingCreateParentBySession.values()) {
      if (parentId === rootSessionId) return true;
    }
    return false;
  }

  getSession(sessionId: SessionId): ISession | null {
    return this.sessions.get(sessionId) ?? null;
  }

  async resolveSessionWorkdir(sessionId: SessionId): Promise<string> {
    const resident = this.sessions.get(sessionId);
    if (resident) return resident.getWorkdir();

    return await resolveTerminalWorkdirFromMetadata({
      sessionId,
      machineId: this.machineId,
      lookupSessionMeta: async (candidateId) => {
        const meta = await this.workspaceDocument.repo.getDocMeta(getSessionRoomId(candidateId));
        if (!meta) return { type: 'missing' as const };
        if (isLoroRepoDocDeleted(meta)) return { type: 'deleted' as const };
        return { type: 'found' as const, meta: meta.meta as SessionMeta };
      },
      resolveLocalProjectRootPath: async (localProjectId) =>
        await resolveWorkspaceLocalProjectRootPathWithRetry(
          this.workspaceDocument.repo,
          this.workspaceId,
          this.machineId,
          localProjectId,
          {
            verifyProjectIdentity: this.workspaceDocument.isEncryptedWorkspace?.() === true,
            requestSync: () =>
              this.workspaceDocument.syncMachineFlockDoc(this.machineId, {
                reason: 'session-fork-workdir-resolve',
                timeoutMs: readLocalProjectRootResolveSyncTimeoutMs(),
              }),
          }
        ),
    });
  }

  async resolveLocalProjectRootPath(localProjectId: LocalProjectId): Promise<string | null> {
    return await resolveWorkspaceLocalProjectRootPathWithRetry(
      this.workspaceDocument.repo,
      this.workspaceId,
      this.machineId,
      localProjectId,
      {
        verifyProjectIdentity: this.workspaceDocument.isEncryptedWorkspace?.() === true,
        requestSync: () =>
          this.workspaceDocument.syncMachineFlockDoc(this.machineId, {
            reason: 'session-fork-local-project-resolve',
            timeoutMs: readLocalProjectRootResolveSyncTimeoutMs(),
          }),
      }
    );
  }

  /**
   * Prepare a forked session's git worktree and setup scripts without spawning
   * an ACP agent process. Used when the fork defers ACP creation to the first
   * dispatched turn via `SessionMeta.pendingAcpFork`.
   */
  async prepareForkWorktree(
    config: ForkWorktreePrepareConfig,
    signal?: AbortSignal
  ): Promise<{ workdir: string; branchName?: string }> {
    signal?.throwIfAborted();
    const workdirConfig = {
      ...config,
      assumeDocExisting: true,
    } as SessionConfig;
    const credentials = await this.prepareGitHubRepoSessionConfig(workdirConfig);
    try {
      const prepared = await this.prepareSessionWorkdir(workdirConfig, credentials, signal);
      if (!prepared.workdir) {
        throw new Error(`Worktree preparation did not resolve a workdir for ${config.sessionId}`);
      }
      return {
        workdir: prepared.workdir,
        ...(prepared.branchName ? { branchName: prepared.branchName } : {}),
      };
    } finally {
      await credentials.release().catch((releaseError: unknown) => {
        this.logger.error(
          `[${config.sessionId}] Failed to release credentials after fork worktree prepare: ${formatErrorWithCauses(releaseError)}`
        );
      });
    }
  }

  async cleanupForkWorktree(config: ForkWorktreeCleanupConfig): Promise<void> {
    const resolved: Partial<SessionConfig> = { ...config };
    if (resolved.project?.kind === 'github' && !resolved.repoId) {
      resolved.repoId = deriveRepoIdFromGitHubRepo(resolved.project.repoFullName);
      resolved.githubRepoUrl = buildGitHubCloneUrl(resolved.project.repoFullName);
    } else if (resolved.project?.kind === 'gitlab' && !resolved.repoId) {
      resolved.repoId = deriveRepoIdFromGitLabRepo(resolved.project.remoteRepo);
    }
    const target = this.resolveSessionWorktreeTarget(resolved as SessionConfig);
    if (!target || !resolved.sessionId) return;
    await target.manager.removeWorktree(resolved.sessionId, true, undefined, {
      baseBranchName: resolved.branch,
    });
  }

  async listMonitorSessions(): Promise<SessionMonitorRuntimeInfo[]> {
    return await Promise.all(
      Array.from(this.sessions.values(), (session) => session.getMonitorRuntimeInfo())
    );
  }

  listPendingMonitorSessionIds(): SessionId[] {
    return Array.from(this.pendingSessionCreates.keys());
  }

  getActiveChildSessionIds(parentSessionId: SessionId): SessionId[] {
    const childSessionIds: SessionId[] = [];
    for (const [sessionId, session] of this.sessions) {
      if (session.getParentSessionId() === parentSessionId) {
        childSessionIds.push(sessionId);
      }
    }
    return childSessionIds;
  }

  isArchiveInFlight(sessionId: SessionId): boolean {
    return this.archiveObservations.has(sessionId);
  }

  observeArchiveChange(sessionId: SessionId, reconcile: () => Promise<void>): Promise<void> {
    const existing = this.archiveObservations.get(sessionId);
    if (existing) {
      existing.repeat = true;
      // If an earlier archive for this session is still waiting in the queue,
      // release it immediately so a restore does not wait behind the backlog.
      this.supersedeQueuedArchive(sessionId);
      return existing.done;
    }

    const observation = { repeat: false, done: Promise.resolve() };
    observation.done = Promise.resolve().then(async () => {
      try {
        do {
          observation.repeat = false;
          await reconcile();
        } while (observation.repeat);
      } finally {
        this.archiveObservations.delete(sessionId);
      }
    });
    this.archiveObservations.set(sessionId, observation);
    return observation.done;
  }

  /**
   * Native sync, its warning and the Lody document release form one transition,
   * so a restore queued behind it never receives a destroyed document.
   */
  async archiveSession(
    sessionId: SessionId,
    options: {
      releaseFailure?: string;
      recordWarning?: (warning: AgentSessionWarning) => Promise<void>;
    } = {}
  ): Promise<void> {
    await this.enqueueArchiveTransition(sessionId, undefined, async (signal) => {
      let warning: AgentSessionWarning | undefined;
      try {
        warning = options.releaseFailure
          ? this.nativeArchiveFailureWarning(sessionId, options.releaseFailure)
          : await this.applyNativeSessionArchive(sessionId, true, signal);
      } catch (error) {
        warning = this.nativeArchiveFailureWarning(sessionId, error);
      }
      try {
        if (warning) await options.recordWarning?.(warning);
      } finally {
        await this.cleanArchivedSessionDoc(sessionId);
      }
    });
  }

  async syncNativeSessionArchive(
    sessionId: SessionId,
    archived: boolean,
    signal?: AbortSignal
  ): Promise<AgentSessionWarning | undefined> {
    if (!archived) this.supersedeQueuedArchive(sessionId);
    return await this.enqueueArchiveTransition(sessionId, signal, (transitionSignal) =>
      this.applyNativeSessionArchive(sessionId, archived, transitionSignal)
    );
  }

  private enqueueArchiveTransition<T>(
    sessionId: SessionId,
    signal: AbortSignal | undefined,
    run: (signal: AbortSignal) => Promise<T>
  ): Promise<T> {
    const lifetime = this.archiveTransitionLifetime.signal;
    const transitionSignal = signal ? AbortSignal.any([lifetime, signal]) : lifetime;
    const previous = this.nativeArchiveJobs.get(sessionId) ?? Promise.resolve();
    // The previous caller reports its error; a failed archive must not fence restore.
    const next = previous.catch(() => {}).then(() => run(transitionSignal));
    this.nativeArchiveJobs.set(sessionId, next);
    void next
      .finally(() => {
        if (this.nativeArchiveJobs.get(sessionId) === next)
          this.nativeArchiveJobs.delete(sessionId);
      })
      .catch(() => undefined);
    return next;
  }

  private async cleanArchivedSessionDoc(sessionId: SessionId): Promise<void> {
    const snapshot = await this.workspaceDocument.repo.getDocMeta(getSessionRoomId(sessionId));
    const meta = snapshot?.meta as SessionMeta | undefined;
    if (meta && !isLoroRepoDocDeleted(snapshot) && meta.isArchived !== true) {
      // A restore committed during synchronization owns the document now.
      this.logger.debug(`[${sessionId}] Archive superseded by restore; keeping session document`);
      return;
    }
    await this.workspaceDocument.cleanSessionDoc(sessionId);
  }

  /** Cancels archive transitions and waits for their ACP process cleanup. */
  private async joinArchiveTransitions(): Promise<void> {
    this.archiveTransitionLifetime.abort();
    const transitions = [
      ...this.nativeArchiveJobs.values(),
      ...Array.from(this.archiveObservations.values(), ({ done }) => done),
    ];
    if (!transitions.length) return;
    await withTimeout(
      Promise.allSettled(transitions),
      TURN_BUDGETS.agentCleanupMs,
      'Agent archive synchronization did not stop after shutdown cancellation'
    );
  }

  /**
   * Drops a not-yet-started queued archive for `sessionId` without consuming a
   * concurrency slot, allowing an incoming restore to re-enter at high priority.
   */
  private supersedeQueuedArchive(sessionId: SessionId): void {
    for (let i = this.nativeArchiveSyncQueue.length - 1; i >= 0; i -= 1) {
      const entry = this.nativeArchiveSyncQueue[i]!;
      if (entry.sessionId === sessionId && entry.archived) {
        this.nativeArchiveSyncQueue.splice(i, 1);
        entry.supersede();
      }
    }
  }

  /**
   * Caps simultaneous standalone ACP archive/restore child processes during bulk
   * archives while letting restores jump ahead of queued archives and aborting
   * queued waiters immediately on shutdown.
   */
  private async runBoundedNativeArchiveSync<T>(
    sessionId: SessionId,
    archived: boolean,
    signal: AbortSignal | undefined,
    work: () => Promise<T>
  ): Promise<T | undefined> {
    const MAX_CONCURRENT_NATIVE_ARCHIVE_SYNCS = 4;
    if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');

    if (this.activeNativeArchiveSyncs < MAX_CONCURRENT_NATIVE_ARCHIVE_SYNCS) {
      this.activeNativeArchiveSyncs += 1;
    } else {
      const acquired = await new Promise<boolean>((resolve, reject) => {
        const priority = archived ? 0 : 1;
        const entry = {
          sessionId,
          archived,
          priority,
          wake: () => {
            signal?.removeEventListener('abort', onAbort);
            resolve(true);
          },
          supersede: () => {
            signal?.removeEventListener('abort', onAbort);
            resolve(false);
          },
        };
        const onAbort = () => {
          const index = this.nativeArchiveSyncQueue.indexOf(entry);
          if (index >= 0) this.nativeArchiveSyncQueue.splice(index, 1);
          reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
        };
        const insertAt = this.nativeArchiveSyncQueue.findIndex(
          (queued) => queued.priority < priority
        );
        if (insertAt === -1) this.nativeArchiveSyncQueue.push(entry);
        else this.nativeArchiveSyncQueue.splice(insertAt, 0, entry);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
      if (!acquired) return undefined;
    }

    try {
      if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
      return await work();
    } finally {
      const next = this.nativeArchiveSyncQueue.shift();
      if (next) next.wake();
      else this.activeNativeArchiveSyncs -= 1;
    }
  }

  private async applyNativeSessionArchive(
    sessionId: SessionId,
    archived: boolean,
    signal: AbortSignal
  ): Promise<AgentSessionWarning | undefined> {
    const snapshot = await this.workspaceDocument.repo.getDocMeta(getSessionRoomId(sessionId));
    const meta = snapshot?.meta as SessionMeta | undefined;
    if (!meta || isLoroRepoDocDeleted(snapshot) || meta.machineId !== this.machineId) return;
    if ((meta.isArchived === true) !== archived || !meta.agentConfigId) return;
    const nativeSessionId = resolveSessionAcpTargetId(meta);
    if (!nativeSessionId) return;
    const provider = await this.workspaceDocument.getAgentConfigById(
      meta.agentConfigId,
      this.machineId
    );
    if (!provider || provider.id !== meta.agentConfigId || provider.machineId !== this.machineId)
      return;
    const result = await this.runBoundedNativeArchiveSync(sessionId, archived, signal, async () => {
      // Re-check live metadata after waiting in the queue so a superseded
      // archive never resolves profiles or spawns an ACP child process.
      const currentSnapshot = await this.workspaceDocument.repo.getDocMeta(
        getSessionRoomId(sessionId)
      );
      const currentMeta = currentSnapshot?.meta as SessionMeta | undefined;
      if (
        !currentMeta ||
        isLoroRepoDocDeleted(currentSnapshot) ||
        currentMeta.machineId !== this.machineId ||
        currentMeta.agentConfigId !== provider.id ||
        (currentMeta.isArchived === true) !== archived ||
        resolveSessionAcpTargetId(currentMeta) !== nativeSessionId
      ) {
        return undefined;
      }
      const managedProfile = await resolveProfileForProvider(
        { workspaceId: this.workspaceId, machineId: this.machineId },
        provider
      );
      if (signal.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
      return await this.syncAgentSessionArchive({
        cliType: provider.cliType,
        agentType: provider.agentType,
        customAcp: provider.customAcp,
        runtimeOverrides: provider.runtimeOverrides,
        agentConfigId: provider.id,
        magpieGatewayUrl: provider.magpieGatewayUrl,
        managedProfile: managedProfile ? toProfileExecution(managedProfile) : undefined,
        env: withoutElectronBootstrapCredentials({ ...process.env, ...provider.env }),
        nativeSessionId,
        archived,
        signal,
        logger: this.logger,
        shouldApply: async () => {
          const current = await this.workspaceDocument.repo.getDocMeta(getSessionRoomId(sessionId));
          const latest = current?.meta as SessionMeta | undefined;
          return (
            !isLoroRepoDocDeleted(current) &&
            latest?.machineId === this.machineId &&
            latest.agentConfigId === provider.id &&
            (latest.isArchived === true) === archived &&
            resolveSessionAcpTargetId(latest) === nativeSessionId
          );
        },
      });
    });
    if (archived && result === 'unsupported')
      return {
        source: 'native-session-archive',
        message:
          'This agent does not advertise archive synchronization. The conversation is archived in Lody only.',
      };
    if (archived && result === 'title-marker')
      return {
        source: 'native-session-archive',
        message:
          'The agent marked its native session title as archived. The session may still appear in its native history picker.',
      };
    return undefined;
  }

  reportNativeArchiveFailure(sessionId: SessionId, error: unknown): void {
    this.emit('onAgentWarning', sessionId, this.nativeArchiveFailureWarning(sessionId, error));
  }

  private nativeArchiveFailureWarning(sessionId: SessionId, error: unknown): AgentSessionWarning {
    this.logger.warn(
      `[${sessionId}] Native session archive synchronization failed: ${formatErrorMessage(error)}`
    );
    return {
      source: 'native-session-archive',
      message:
        'Agent archive synchronization failed. The Lody archive state is unchanged. Restore and archive the conversation again to retry.',
    };
  }

  /**
   * Invalidate cached GitHub token for a specific repo.
   * Called when an auth failure is detected to force a fresh token fetch on retry.
   */
  invalidateGitHubToken(repoFullName: string): void {
    if (!this.githubTokenManager) {
      return;
    }
    this.githubTokenManager.invalidate(repoFullName);
  }

  /**
   * Invalidate all cached GitHub tokens.
   * Called when a global auth issue is detected (e.g., CLI token expired).
   */
  invalidateAllGitHubTokens(): void {
    if (!this.githubTokenManager) {
      return;
    }
    this.githubTokenManager.invalidateAll();
  }

  setRequestPermissionHandler(
    handler: (
      sessionId: SessionId,
      requestId: string,
      request: RequestPermissionRequest,
      agentClient: AgentClient,
      signal?: AbortSignal
    ) => Promise<RequestPermissionResponse>
  ) {
    this.requestPermissionHandler = handler;
  }

  async setSessionError(sessionId: SessionId, _error: string): Promise<void> {
    const sessionDoc = await this.workspaceDocument.getOrCreateSessionDoc(sessionId);
    if (sessionDoc) {
      // Errors are turn-level, not session-level. Set session to idle.
      await sessionDoc.setStatus(SessionStatusFactory.idle());
    }
  }

  private registerSessionEvents(session: Session): void {
    const onOutput = (event: SessionOutputEvent): void => {
      this.emit('output', event);
    };
    const onError = (event: SessionErrorEvent): void => {
      this.emit('error', event);
    };
    const onExit = (event: SessionExitEvent): void => {
      const current = this.sessions.get(event.sessionId);
      if (current && current !== session) return;
      if (this.sessions.get(event.sessionId) === session) this.sessions.delete(event.sessionId);
      void this.rebalanceSessionSandboxes();
      this.emit('exit', event);
    };
    const onTerminated = (event: SessionExitEvent): void => {
      const current = this.sessions.get(event.sessionId);
      if (current && current !== session) return;
      if (this.sessions.get(event.sessionId) === session) this.sessions.delete(event.sessionId);
      void this.rebalanceSessionSandboxes();
      const terminatedEvent: SessionTerminatedEvent = {
        sessionId: event.sessionId,
        exitCode: event.exitCode,
      };
      this.emit('terminated', terminatedEvent);
    };
    session.on('output', onOutput);
    session.on('error', onError);
    session.on('exit', onExit);
    session.on('terminated', onTerminated);
    this.sessionEventDetachers.set(session, () => {
      session.off('output', onOutput);
      session.off('error', onError);
      session.off('exit', onExit);
      session.off('terminated', onTerminated);
    });
  }

  /**
   * Stop publishing a Session instance's lifecycle events and drop it from the
   * live map. Only for an instance that was registered by `createSessionInner`
   * but never reached a caller, or retired between prompts for reconfiguration or failed release.
   * The owning execution path handles replacement and failures. Keyed by instance, not session id, because a
   * recovery path may already be creating the replacement under the same id.
   */
  detachSession(session: ISession): void {
    this.sessionEventDetachers.get(session)?.();
    this.sessionEventDetachers.delete(session);
    if (this.sessions.get(session.sessionId) === session) {
      this.emit('onNativeWorkChanged', session.sessionId, null);
      this.sessions.delete(session.sessionId);
      void this.rebalanceSessionSandboxes().catch((cause: unknown) =>
        this.logger.warn(`Sandbox rebalance after detach failed: ${formatErrorMessage(cause)}`)
      );
    }
  }

  private async rebalanceSessionSandboxes(): Promise<void> {
    const run = async (): Promise<void> => {
      const activeSessions = [...this.sessions.values()];
      if (activeSessions.length === 0) {
        return;
      }

      // Limits are recomputed from machine capacity on every membership change so the
      // aggregate execution plane stays within the shared budget while leaving headroom
      // for the control plane. See docs/exec-sandbox.md and specs/container-resources.md.
      const limits = calculateAutomaticSessionSandboxLimits(
        {
          totalMemoryBytes: getEffectiveMemoryLimitBytes(),
          totalCpuCount: os.cpus().length,
        },
        activeSessions.length
      );

      const results = await Promise.allSettled(
        activeSessions.map(async (session) => {
          await session.applyExecutionPlaneLimits(limits);
        })
      );

      results.forEach((result, index) => {
        if (result.status === 'rejected') {
          const session = activeSessions[index];
          this.logger.debug(
            `[${session?.sessionId ?? 'unknown'}] Failed to apply execution-plane limits: ${
              result.reason instanceof Error ? result.reason.message : String(result.reason)
            }`
          );
        }
      });
    };

    const next = this.sandboxRebalanceChain.then(run, run);
    this.sandboxRebalanceChain = next.catch(() => {});
    await next;
  }
}
import {
  freezeSessionProfile,
  resolveProfileForProvider,
  toProfileExecution,
} from '../agent/managed-profile';
