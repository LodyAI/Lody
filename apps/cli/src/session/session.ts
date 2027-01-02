import { providerBindingFingerprint, type ProviderBinding } from './automation-observations';
import { CommandTimedOut } from '@lody/shared/node/process';
import { TURN_BUDGETS } from './turn-budgets';
import { nativeSessionCredentials, type SessionCredentials } from './session-credentials';
import { applyMemoryEnvironment } from '@/lib/memory-providers';
import EventEmitter from 'eventemitter3';
import { clearGitHubTokenEnv } from '@/lib/gh-token-env';
import { applyNonOwnerShellEnv } from '@/lib/non-owner-shell-env';
import { prependGhShimBinDirToPath } from '@/lib/gh-shim-script';
import { applyRyugiHostsConfigEnv } from '@/lib/ryugi-host';
import {
  ACPSessionId,
  type AgentConfigCliType,
  type AgentConfigId,
  type AgentType,
  getServerNow,
  isLodyMemoryBinding,
  MachineId,
  SessionId,
} from '@lody/shared';
import type { CreateAgentConfig, ISession, SessionMonitorRuntimeInfo } from './session-manager';
import {
  SessionConfig,
  SessionStatus,
  SessionOutputEvent,
  SessionErrorEvent,
  SessionExitEvent,
} from './types';
import { JsonLinesParser } from '../utils/json-lines-parser';
import path from 'path';
import { Logger } from '@/utils/logger';
import { ndJsonStream } from '@/agent/drivers/protocol-driver';
import * as fs from 'fs';
import {
  prepareProfileSpawn,
  toProfileExecution,
  type PreparedProfileLaunch,
} from '@/agent/managed-profile';
import type { AcpStartupTimeoutOptions, AgentClient } from '@/agent/agent-client';
import type { SessionMcpMount } from '@/agent/session-mcp-resolver';
import { createAcpClient, prepareAcpProcessEnvironmentLegacy } from '@/agent/acp-runner';
import { withAcpSessionStartSlot } from '@/agent/acp-session-start-gate';
import {
  AcpStartupProcessError,
  AcpStartupProcessExitError,
  appendStderrTail,
  createAcpStartupMonitor,
} from '@/agent/acp-startup-monitor';
import { runNpxStartupWithRecovery } from '@/agent/acp-npx-startup-policy';
import { runCodexRefreshStartupWithRetry } from './codex-refresh-startup';
import { ensureLodyDataDir, getLodyDataDir } from '@lody/shared/node/installation-profile';
import { withLodyNpmCacheForNpx } from '@/agent/npx-cache';
import { resolveDeepSeekHarnessSpawn } from '@/agent/deepseek-harness-runtime';
import {
  type AcpLauncher,
  captureAcpSpawnFailed,
  classifyCliSpawnReason,
  resolveAcpLauncher,
} from '@/agent/acp-analytics';
import { resolveElectronRunAsNodeEnv } from '@/electron-bootstrap-env';
import { scrubInheritedClaudeAuthEnv, shouldScrubClaudeAuthEnv } from '@/agent/claude-env-conflict';
import { getCachedLoginShellEnvSyncLegacy, getLoginShellEnvLegacy } from '@/agent/login-shell-env';
import { mergeLoginShellEnv, withDefaultAcpPathEntries } from '@/agent/setting';
import { withLoopbackNoProxy } from '@lody/shared/proxy-env';
import { ShellTerminalManager, TerminalManager } from './terminal-manager';
import { decodeBuffer } from '@/utils/encoding';
import {
  createNoopSessionSandbox,
  createSessionResourceLimitError,
  type SessionProcessHandle,
  type SessionSandboxLimits,
  type SessionSandbox,
} from './session-sandbox';
import { formatErrorMessage } from '@/utils/format-error';
import { truncateLogText } from '@/utils/log-format';
import { createStdinWritableStream, createStdoutReadableStream } from '@/utils/stream';
import { resolveSessionGitIdentity } from './git-identity';
import {
  normalizeAcpSessionCapabilities,
  type AcpCapabilitiesResult,
} from '@/agent/acp-capability-normalization';
import { SessionTerminationLegacyController } from './session-termination';

type SessionEvents = {
  output: (event: SessionOutputEvent) => void;
  error: (event: SessionErrorEvent) => void;
  exit: (event: SessionExitEvent) => void;
  terminated: (event: SessionExitEvent) => void;
};

export const getDefaultSessionWorkdir = (sessionId: SessionId): string =>
  path.join(getLodyDataDir(), 'chats', sessionId);

export const ensureDefaultSessionWorkdir = (sessionId: SessionId): string => {
  const dir = getDefaultSessionWorkdir(sessionId);
  if (fs.existsSync(dir)) {
    return dir;
  }
  // The data root is checked separately so an unreachable one is reported as Lody's
  // own directory. It is also what the agent's tools see as the cwd's parent, so a
  // silent `mkdir` failure here surfaces later as a git error naming a path the user
  // never picked.
  ensureLodyDataDir();
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};

function createAbortPromise(signal?: AbortSignal):
  | {
      promise: Promise<never>;
      dispose: () => void;
    }
  | undefined {
  if (!signal) {
    return undefined;
  }
  let rejectAbort: ((reason: Error) => void) | undefined;
  const promise = new Promise<never>((_resolve, reject) => {
    rejectAbort = reject;
  });
  const abort = () => {
    const error = new Error('ACP startup aborted');
    error.name = 'AbortError';
    rejectAbort?.(error);
  };
  if (signal.aborted) {
    abort();
  } else {
    signal.addEventListener('abort', abort, { once: true });
  }
  return {
    promise,
    dispose: () => signal.removeEventListener('abort', abort),
  };
}

export class Session extends EventEmitter<SessionEvents> implements ISession {
  private sandboxCleanupFailed = false;

  readonly sessionId: SessionId;
  private readonly config: SessionConfig;
  /** In-memory identity of the mounted workspace MCP servers; never persisted or logged. */
  private mcpMount: SessionMcpMount | undefined;
  private readonly logger: Logger;
  private fixedWorkdir?: string;
  private status: SessionStatus['status'] = 'created';
  private readonly startedAtMs = getServerNow();
  private activeProcess: SessionProcessHandle | null = null;
  private agentProcess: SessionProcessHandle | null = null;
  private capturedActiveProcessForTermination: SessionProcessHandle | null = null;
  private capturedAgentProcessForTermination: SessionProcessHandle | null = null;
  private readonly terminationController: SessionTerminationLegacyController;
  private readonly sandbox: SessionSandbox;
  private gitIdentity: { id: string; name: string; email: string };
  public agentClient: AgentClient | null = null;
  public acpSessionId: ACPSessionId | null = null;
  private acpCapabilities: AcpCapabilitiesResult | null = null;
  private acpCapabilitySourceVersion: string | null = null;
  private releaseExternalMcpServers?: () => Promise<void>;
  public terminalManager: TerminalManager;

  constructor(
    config: SessionConfig,
    logger: Logger,
    workdir?: string,
    sandbox: SessionSandbox = createNoopSessionSandbox(),
    private readonly credentials: SessionCredentials = nativeSessionCredentials
  ) {
    super();
    this.config = config;
    this.logger = logger;
    this.fixedWorkdir = workdir;
    this.sandbox = sandbox;
    this.sessionId = config.sessionId!;
    this.gitIdentity = {
      id: config.requesterUserId,
      name: config.userName,
      email: config.userEmail,
    };
    this.terminalManager = new ShellTerminalManager({
      logger: this.logger,
      sessionLabel: this.sessionId,
      getActiveAcpSessionId: () => this.acpSessionId,
      resolveWorkdir: (cwd?: string) => cwd ?? this.getWorkdir(),
      buildEnv: (overrides?: Record<string, string>) => this.buildShellEnv(overrides),
      sandbox: this.sandbox,
      onResourceLimitExceeded: (violation) => {
        void this.handleResourceLimitExceeded(
          createSessionResourceLimitError(this.sessionId, violation)
        );
      },
    });
    this.terminationController = new SessionTerminationLegacyController({
      sessionId: this.sessionId,
      onStartStopping: (force) => {
        this.logger.debug(`[${this.sessionId}] Terminating session${force ? ' (force)' : ''}`);
        this.status = 'stopping';
        this.capturedActiveProcessForTermination = this.activeProcess;
        this.capturedAgentProcessForTermination = this.agentProcess;
      },
      onEscalateForce: async () => {
        this.logger.debug(`[${this.sessionId}] Escalating in-flight termination to force`);
        await Promise.allSettled([
          this.activeProcess?.terminate(true),
          this.agentProcess?.terminate(true),
          this.sandbox.terminate(true),
        ]);
      },
      disposeTerminals: async () => {
        const acpSessionId = this.acpSessionId;
        const disposeAll = this.terminalManager.disposeAll?.bind(this.terminalManager);
        if (!acpSessionId || !disposeAll) return;
        try {
          await disposeAll(acpSessionId);
        } catch (error) {
          this.logger.debug(
            `[${
              this.sessionId
            }] Failed to dispose ACP terminals during terminate: ${formatErrorMessage(error)}`
          );
        }
      },
      closeAcpSession: async () => {
        const acpSessionId = this.acpSessionId;
        if (!acpSessionId || !this.agentClient?.isCreated()) return;
        try {
          await this.agentClient.closeSession(acpSessionId);
        } catch (error) {
          this.logger.debug(
            `[${this.sessionId}] Failed to close ACP session during terminate: ${formatErrorMessage(
              error
            )}`
          );
        }
      },
      terminateActiveProcess: async (force) => {
        this.capturedActiveProcessForTermination =
          this.activeProcess ?? this.capturedActiveProcessForTermination;
        await this.capturedActiveProcessForTermination?.terminate(force);
      },
      terminateAgentProcess: async (force) => {
        this.capturedAgentProcessForTermination =
          this.agentProcess ?? this.capturedAgentProcessForTermination;
        await this.capturedAgentProcessForTermination?.terminate(force);
      },
      terminateSandbox: async (force) => {
        await this.sandbox.terminate(force);
      },
      onPhysicalTerminationFailed: (failures) => {
        for (const failure of failures) {
          this.logger.error(
            `[${this.sessionId}] Session process termination failed: ${formatErrorMessage(failure)}`
          );
        }
        // Keep the sandbox registry, process handles and credentials for explicit recovery.
        this.status = 'failed';
      },
      cleanupSandbox: async () => {
        if (this.sandboxCleanupFailed && this.sandbox.recoverCleanup) {
          await this.sandbox.recoverCleanup();
        } else {
          await this.sandbox.cleanup();
        }
        this.sandboxCleanupFailed = false;
      },
      onSandboxCleanupFailed: () => {
        this.sandboxCleanupFailed = true;
        this.status = 'failed';
      },
      shutdownAgentRuntime: async () => {
        if (this.agentClient?.shutdownRuntime) {
          await this.agentClient.shutdownRuntime();
        }
      },
      releaseCredentials: async () => {
        await this.credentials.release();
      },
      cleanupExternalMcp: async () => {
        await this.cleanupExternalMcpServers();
      },
      onFinalized: (hasPostCleanupFailures) => {
        const activeProcess = this.capturedActiveProcessForTermination;
        const agentProcess = this.capturedAgentProcessForTermination;
        this.capturedActiveProcessForTermination = null;
        this.capturedAgentProcessForTermination = null;
        this.activeProcess = null;
        this.agentProcess = null;
        this.agentClient = null;
        this.acpSessionId = null;
        this.acpCapabilities = null;

        this.status = hasPostCleanupFailures ? 'failed' : 'terminated';

        const event: SessionExitEvent = {
          sessionId: this.sessionId,
          exitCode: agentProcess?.child.exitCode ?? activeProcess?.child.exitCode ?? 0,
        };
        this.emit('terminated', event);
      },
    });
  }

  getWorkdir(): string {
    if (this.fixedWorkdir) {
      try {
        const stat = fs.statSync(this.fixedWorkdir);
        if (!stat.isDirectory()) {
          throw new Error(`Session workdir is not a directory: ${this.fixedWorkdir}`);
        }
      } catch (error) {
        const code =
          error && typeof error === 'object' && 'code' in error
            ? (error as { code?: unknown }).code
            : null;
        if (code === 'ENOENT') {
          throw new Error(`Session workdir does not exist: ${this.fixedWorkdir}`, {
            cause: error,
          });
        }
        throw error;
      }
      return this.fixedWorkdir;
    }
    return ensureDefaultSessionWorkdir(this.sessionId);
  }

  getHostWorkdir(): string | null {
    return this.getWorkdir();
  }

  peekHostWorkdir(): string | null {
    const candidate = this.fixedWorkdir ?? getDefaultSessionWorkdir(this.sessionId);
    return fs.statSync(candidate, { throwIfNoEntry: false })?.isDirectory() ? candidate : null;
  }

  getParentSessionId(): SessionId | undefined {
    return this.config.parentSessionId;
  }

  getExecutionScope(): Pick<SessionConfig, 'project' | 'projectRun' | 'parentSessionId'> {
    return {
      project: this.config.project,
      projectRun: this.config.projectRun,
      parentSessionId: this.config.parentSessionId,
    };
  }

  /** Whether this Session still owns a live ACP agent process not yet stopping. */
  hasLiveAgentProcess(): boolean {
    return (
      this.agentProcess !== null &&
      !this.terminationController.isTerminatingSync() &&
      this.status !== 'stopping' &&
      this.status !== 'terminated' &&
      this.status !== 'failed'
    );
  }

  async applyExecutionPlaneLimits(limits: SessionSandboxLimits): Promise<void> {
    await this.sandbox.applyLimits(limits);
  }

  async readResourceAccounting(): Promise<SessionMonitorRuntimeInfo['accounting']> {
    try {
      return await this.sandbox.readResourceAccounting();
    } catch (error) {
      return {
        kind: 'unavailable',
        reason: formatErrorMessage(error),
      };
    }
  }

  async getMonitorRuntimeInfo(): Promise<SessionMonitorRuntimeInfo> {
    const accounting = await this.readResourceAccounting();
    return {
      sessionId: this.sessionId,
      parentSessionId: this.config.parentSessionId ?? null,
      agentCliType: this.config.agentCliType,
      agentType: this.config.agentType,
      startedAtMs: this.startedAtMs,
      runtimeStatus:
        this.status === 'existing' || this.status === 'stopped' ? 'created' : this.status,
      accounting,
    };
  }

  async exec(command: string, args: string[], workdir: string, isAI: boolean): Promise<string> {
    if (this.status === 'failed' || this.status === 'stopping' || this.status === 'terminated') {
      throw new Error(`Session ${this.sessionId} is not running`);
    }
    const execPromise = await this.runCommand(command, args, workdir, isAI);
    return execPromise;
  }

  /**
   * Terminate every process this Session started and release its sandbox.
   *
   * Delegated to the Effect v4 `SessionTerminationCoordinator`: concurrent calls
   * coalesce onto one run so `terminated` emits once, forced calls escalate an
   * in-flight graceful stop immediately, and failed attempts reset cleanly so a
   * later call can retry physical cleanup on surviving process trees.
   */
  terminate(force: boolean = false): Promise<void> {
    return this.terminationController.terminate(force);
  }

  /**
   * Update git identity for commits made in this session.
   * This should be called when a new user sends a chat request to an existing session.
   */
  updateGitIdentity(
    userName: string,
    userEmail: string,
    userId: string | undefined,
    options: {
      preferMachineIdentity: boolean;
      preference?: import('@lody/shared').MemberGitIdentityPreference;
      accountProfile?: import('@lody/shared').GitIdentityAccountProfile;
      machine?: import('./git-identity').MachineGitIdentity;
    }
  ): void {
    const configEnv = this.config.env ?? {};
    const requested = options.accountProfile ?? { name: userName, email: userEmail };
    let workdir: string | undefined;
    if (!options.machine) {
      try {
        workdir = this.getWorkdir();
      } catch {
        workdir = undefined;
      }
    }
    // Only an explicit decision is exported: GIT_AUTHOR_*/GIT_COMMITTER_* beat every Git
    // config scope. An owner's own Git setup is left to Git unless they opt into overriding
    // it. The env is per agent process, so a shared machine never mixes requesters.
    const identity = resolveSessionGitIdentity(requested, {
      preferMachineIdentity: options.preferMachineIdentity,
      preference: options.preference,
      workdir,
      machine: options.machine,
    });
    for (const [key, value] of [
      ['GIT_AUTHOR_NAME', identity.name],
      ['GIT_COMMITTER_NAME', identity.name],
      ['GIT_AUTHOR_EMAIL', identity.email],
      ['GIT_COMMITTER_EMAIL', identity.email],
    ] as const) {
      if (identity.inject) configEnv[key] = value;
      else delete configEnv[key];
    }
    this.config.env = configEnv;
    this.gitIdentity = {
      id: userId ?? this.gitIdentity.id,
      name: requested.name?.trim() || identity.name,
      email: requested.email?.trim() || identity.email,
    };
    this.logger.debug(
      `[${this.sessionId}] Git identity updated: ${identity.name} <${identity.email}> (source=${identity.source}, ${identity.inject ? 'exported' : 'native Git config'})`
    );
  }

  /** The requester profile this Session resolved, for a fork by the same requester. */
  getGitIdentityForUser(userId: string): { id: string; name: string; email: string } | null {
    return this.gitIdentity.id === userId ? { ...this.gitIdentity } : null;
  }

  getGitHubCredentials(): SessionCredentials {
    return this.credentials;
  }

  getProviderBinding(): ProviderBinding | undefined {
    const config = this.config;
    if (!config.agentConfigId) return undefined;
    return {
      bindingId: config.agentConfigId,
      fingerprint: providerBindingFingerprint({
        id: config.agentConfigId,
        cliType: config.agentCliType,
        agentType: config.agentType,
        env: config.env,
        customAcp: config.customAcp,
        runtimeOverrides: config.runtimeOverrides,
        codexAuth: config.codexAuth,
        accountProfile: config.accountProfile,
        profileSharedAssets: config.profileSharedAssets === true ? true : undefined,
        magpieGatewayUrl: config.magpieGatewayUrl,
      }),
    };
  }

  getAgentIdentity(): {
    agentConfigId?: AgentConfigId;
    cliType: AgentConfigCliType;
    agentType: AgentType;
  } {
    return {
      ...(this.config.agentConfigId ? { agentConfigId: this.config.agentConfigId } : {}),
      cliType: this.config.agentCliType,
      agentType: this.config.agentType,
    };
  }

  getMcpServerIds(): Readonly<SessionConfig['mcpServerIds']> {
    return [...this.config.mcpServerIds];
  }

  getMcpMount(): SessionMcpMount | undefined {
    return this.mcpMount;
  }

  getMemoryBinding(): SessionConfig['memory'] {
    return this.config.memory;
  }

  getExposeBotTools(): import('@/mcp/lody-mcp-http-protocol').BotToolsExposure {
    return this.config.exposeBotTools ?? 'none';
  }

  updateEnv(env: Record<string, string | undefined>): void {
    const configEnv = this.config.env ?? {};
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) {
        // Keep an explicit undefined override. Deleting would let buildShellEnv()
        // re-inherit host vars like GH_TOKEN from process.env.
        configEnv[key] = undefined as unknown as string;
      } else {
        configEnv[key] = value;
      }
    }
    this.config.env = configEnv;
  }

  private handleParserData = (data: unknown): void => {
    const json = JSON.stringify(data);
    this.emitOutput(json);
  };

  private handleParserError = (error: unknown): void => {
    const message = formatErrorMessage(error);
    this.logger.error(`[${this.sessionId}] Parser error: ${message}`);
  };

  private buildShellEnv(
    extraEnv?: Record<string, string>,
    loginShellEnv: NodeJS.ProcessEnv = getCachedLoginShellEnvSyncLegacy()
  ): NodeJS.ProcessEnv {
    const configEnv = this.config.env ?? {};
    const workspaceSessionId = this.config.parentSessionId ?? this.sessionId;

    // Git identity is set directly via GIT_AUTHOR_*/GIT_COMMITTER_* in configEnv
    // (see updateGitIdentity and session-manager.ts)

    const merged: NodeJS.ProcessEnv = {
      ...process.env,
      ...configEnv,
      ...extraEnv,
      TERM: 'xterm-256color',
      PS1: '',
      PROMPT_COMMAND: '',
      LODY_SESSION_ID: this.sessionId,
      LODY_AGENT_SESSION_ID: this.sessionId,
      LODY_WORKSPACE_SESSION_ID: workspaceSessionId,
      LODY_AGENT_ROLE_ID: this.config.agentRoleId || undefined,
      LODY_PARENT_SESSION_ID: this.config.parentSessionId || undefined,
      LODY_OPENED_BY_SESSION_ID: this.config.openedBySessionId || undefined,
    };

    // Same ENOENT trap as the ACP runner: overlay the login-shell env so a
    // GUI/daemon launch with a minimal PATH can still find agent binaries. This
    // path is synchronous (terminal-manager callback), so read the cached env;
    // withDefaultAcpPathEntries covers the not-yet-warmed first call.
    //
    // This MUST happen before the scrub below: the login profile (~/.zshrc) is a
    // second source of ANTHROPIC_*/CLAUDE_CODE_* vars that the scrub never saw
    // otherwise. Scrubbing first and overlaying after would let a stray
    // `ANTHROPIC_API_KEY` from the shell silently override a configured
    // `ANTHROPIC_AUTH_TOKEN` — the exact override the scrub exists to prevent.
    // Same ENOENT trap as the ACP runner: overlay the login-shell env so a
    // GUI/daemon launch with a minimal PATH can still find agent binaries. This
    // path is synchronous (terminal-manager callback), so read the cached env;
    // withDefaultAcpPathEntries covers the not-yet-warmed first call.
    //
    // This MUST happen before the scrub below: the login profile (~/.zshrc) is a
    // second source of ANTHROPIC_*/CLAUDE_CODE_* vars that the scrub never saw
    // otherwise. Scrubbing first and overlaying after would let a stray
    // `ANTHROPIC_API_KEY` from the shell silently override a configured
    // `ANTHROPIC_AUTH_TOKEN` — the exact override the scrub exists to prevent.
    const withLoginShell = mergeLoginShellEnv(merged, loginShellEnv);

    // Preserve explicit NO_COLOR/FORCE_COLOR from any env source. Only inject
    // the default after the login shell has been merged so an explicit color
    // setting cannot be silently overridden by this default.
    const hasExplicitColorEnv =
      Object.hasOwn(withLoginShell, 'NO_COLOR') || Object.hasOwn(withLoginShell, 'FORCE_COLOR');
    const withDefaultColor = hasExplicitColorEnv
      ? withLoginShell
      : { ...withLoginShell, FORCE_COLOR: '1' };

    // For Claude-like builtins, when the user has explicit auth/routing config (preset or
    // manual), strip inherited ANTHROPIC_*/CLAUDE_CODE_* vars (from the host
    // process env *and* the login shell) so e.g. a stray `ANTHROPIC_API_KEY`
    // doesn't override a configured `ANTHROPIC_AUTH_TOKEN`, and
    // `CLAUDE_CODE_USE_BEDROCK=1` doesn't reroute a configured `ANTHROPIC_BASE_URL`.
    const agentEnv = shouldScrubClaudeAuthEnv(this.config.agentCliType, this.config.agentType)
      ? scrubInheritedClaudeAuthEnv(withDefaultColor, { ...configEnv, ...extraEnv })
      : withDefaultColor;
    // The child talks to Lody's own loopback services (MCP HTTP host, preview
    // gateway); a proxy inherited from the host process or the login shell
    // must never intercept those. Runs last so a proxy contributed by the
    // login shell is covered too.
    const finalEnv = withLoopbackNoProxy(
      withDefaultAcpPathEntries(agentEnv, this.config.agentType)
    );
    const policy = this.credentials.mode === 'managed' ? this.credentials.lease : undefined;
    const isNonOwner = Boolean(policy && (!policy.active || !policy.allowLocalAuth));
    if (policy) {
      if (isNonOwner) {
        clearGitHubTokenEnv(finalEnv);
        applyNonOwnerShellEnv(finalEnv, policy.stateFilePath);
      } else if (policy.stateFilePath) {
        finalEnv.PATH = prependGhShimBinDirToPath(finalEnv.PATH, policy.stateFilePath);
      }
      // Shell/agent overrides cannot select a different session's authority.
      for (const key of Object.keys(configEnv)) {
        if (
          key.startsWith('LODY_GIT_CRED_') ||
          key.startsWith('GIT_CONFIG_') ||
          key === 'GIT_EXEC_PATH' ||
          key === 'LODY_GIT_LOCAL_CONFIG'
        )
          finalEnv[key] = configEnv[key];
      }
    }
    /** Owner sessions only: skip RYUGI_HOSTS_CONFIG when local owner auth is disabled. */
    if (!isNonOwner) {
      applyRyugiHostsConfigEnv(finalEnv, {
        onError: (error) =>
          this.logger.debug(
            `[${this.sessionId}] Skipping Ryugi hosts config injection: ${formatErrorMessage(error)}`
          ),
      });
    }
    /** Desktop launches the CLI under ELECTRON_RUN_AS_NODE; agents are normal Node processes and must not inherit it. agent-client.ts/pi-extensions.ts read process.env directly, so this stays last. */
    delete finalEnv.ELECTRON_RUN_AS_NODE;
    return finalEnv;
  }

  async createAgent(callbacks: CreateAgentConfig): Promise<string> {
    this.releaseExternalMcpServers = callbacks.releaseExternalMcpServers;
    const releaseMcp = callbacks.releaseExternalMcpServers;
    let established = false;
    this.acpCapabilitySourceVersion = callbacks.capabilitySourceVersion ?? null;
    const loginShellEnv = await getLoginShellEnvLegacy();
    callbacks.abortSignal?.throwIfAborted();
    const env = withLodyNpmCacheForNpx(
      callbacks.command,
      this.buildShellEnv(callbacks.env, loginShellEnv)
    );
    const launcher: AcpLauncher = resolveAcpLauncher(callbacks.command);
    const spawnAnalyticsProps = {
      cliType: callbacks.cliType,
      agentType: callbacks.agentType,
      launcher,
      isResume: !!callbacks.resumeSessionId,
      sessionId: this.sessionId,
      ...(this.config.workspaceId ? { workspaceId: this.config.workspaceId } : {}),
    };
    let lastStderrTail = '';
    let lastAgentProcessHandle: SessionProcessHandle | null = null;

    const cleanupFailedAttempt = async (): Promise<void> => {
      const handle = lastAgentProcessHandle;
      if (!handle) {
        return;
      }
      try {
        await handle.terminate(true);
      } catch (error) {
        this.logger.debug(
          `[${
            this.sessionId
          }] Failed to terminate ACP startup attempt before retry: ${formatErrorMessage(error)}`
        );
      } finally {
        if (this.agentProcess === handle) {
          this.agentProcess = null;
        }
        lastAgentProcessHandle = null;
      }
    };

    const attemptCreateAgent = async (
      startupTimeouts?: AcpStartupTimeoutOptions,
      markRuntimeReady?: () => void
    ): Promise<string> => {
      lastStderrTail = '';
      lastAgentProcessHandle = null;
      this.logger.debug(
        `[${this.sessionId}] Starting ACP agent process (cwd=${this.getWorkdir()} cmd=${
          callbacks.command
        } args=${JSON.stringify(callbacks.args ?? [])})`
      );
      let agentProcessHandle: SessionProcessHandle;
      let preparedLaunch: PreparedProfileLaunch | undefined;
      try {
        callbacks.abortSignal?.throwIfAborted();
        const managedProfile = this.config.managedProfile;
        let spawnArgs = callbacks.args ?? [];
        if (managedProfile) {
          preparedLaunch = await prepareProfileSpawn(toProfileExecution(managedProfile), env, {
            mode: 'acp',
            logger: this.logger,
          });
          spawnArgs = [...preparedLaunch.prependArgs, ...spawnArgs];
        }
        const spawnEnv = applyMemoryEnvironment(
          preparedLaunch ? preparedLaunch.env : env,
          this.config.memory
        );
        const startupEnv = await prepareAcpProcessEnvironmentLegacy(
          { command: callbacks.command, args: spawnArgs, env: callbacks.env },
          spawnEnv,
          { logger: this.logger, signal: callbacks.abortSignal, cwd: this.getWorkdir() }
        );
        callbacks.abortSignal?.throwIfAborted();
        const executable = resolveDeepSeekHarnessSpawn({
          command: callbacks.command,
          args: spawnArgs,
          env: startupEnv,
          workdir: this.getWorkdir(),
        });
        const isSorbetConnector =
          this.config.agentCliType === 'builtin' &&
          this.config.agentType === 'sorbet' &&
          executable.args.some((arg) => arg.endsWith('stdio-cli.js'));
        const spawn = () =>
          this.sandbox.spawn(executable.command, executable.args, {
            cwd: this.getWorkdir(),
            ...(isSorbetConnector ? { singleProcessOnly: true } : {}),
            env: resolveElectronRunAsNodeEnv(
              executable.command,
              callbacks.withManagedProvider
                ? {
                    ...callbacks.env,
                    ...Object.fromEntries(
                      Object.entries(startupEnv).filter(([key]) =>
                        ['PATH', 'HOME', 'TMPDIR', 'LANG', 'TZ', 'NODE_ENV'].includes(key)
                      )
                    ),
                  }
                : startupEnv
            ),
            stdio: ['pipe', 'pipe', 'pipe'],
          });
        agentProcessHandle = await (callbacks.withManagedProvider
          ? callbacks.withManagedProvider(spawn)
          : spawn());
        preparedLaunch?.recordSpawnedPid(agentProcessHandle.child.pid);
        agentProcessHandle.onExit(() => {
          void preparedLaunch?.release();
        });
        agentProcessHandle.onError(() => {
          void preparedLaunch?.release();
        });
      } catch (error) {
        await preparedLaunch?.release();
        captureAcpSpawnFailed({ ...spawnAnalyticsProps, reason: classifyCliSpawnReason(error) });
        throw error;
      }
      const agentProcess = agentProcessHandle.child;

      this.agentProcess = agentProcessHandle;
      lastAgentProcessHandle = agentProcessHandle;

      agentProcessHandle.onError((err) => {
        this.logger.error(`[${this.sessionId}] Agent process error: ${err.message}`);
      });

      agentProcessHandle.onExit((code, signal) => {
        this.logger.debug(
          `[${this.sessionId}] ACP agent process exited with code ${code} signal ${signal}`
        );
        const wasActiveProcess = this.agentProcess === agentProcessHandle;
        if (wasActiveProcess) {
          this.agentProcess = null;
          callbacks.onNativeWorkChanged?.(null);
        }
        if (established) {
          if (
            wasActiveProcess &&
            this.status !== 'stopping' &&
            this.status !== 'terminated' &&
            this.agentClient?.handleUnexpectedProcessExit
          ) {
            const client = this.agentClient;
            const notifyExit = () => {
              if (this.status === 'stopping' || this.status === 'terminated') return;
              client.handleUnexpectedProcessExit(code, signal);
            };
            const stdout = agentProcess.stdout;
            if (stdout && !stdout.readableEnded && !stdout.destroyed) {
              let settled = false;
              const finish = () => {
                if (settled) return;
                settled = true;
                clearTimeout(fallbackTimer);
                stdout.off('end', finish);
                stdout.off('close', finish);
                setImmediate(notifyExit);
              };
              const fallbackTimer = setTimeout(finish, 100);
              fallbackTimer.unref?.();
              stdout.once('end', finish);
              stdout.once('close', finish);
            } else {
              setImmediate(notifyExit);
            }
          }
          void this.cleanupExternalMcpServers(releaseMcp).catch(() => {
            this.logger.error(`[${this.sessionId}] MCP connection cleanup failed.`);
          });
        }
        void agentProcessHandle
          .inspectExit(code, signal)
          .then((violation) => {
            if (violation) {
              return this.handleResourceLimitExceeded(
                createSessionResourceLimitError(this.sessionId, violation)
              );
            }
            return undefined;
          })
          .catch((error: unknown) => {
            this.logger.debug(
              `[${
                this.sessionId
              }] Failed to inspect agent exit for resource limits: ${formatErrorMessage(error)}`
            );
          });
      });
      callbacks.abortSignal?.throwIfAborted();

      // Use setEncoding to handle UTF-8 multibyte boundaries correctly
      let stderrTail = '';
      agentProcess.stderr?.setEncoding('utf8');
      agentProcess.stderr?.on('data', (chunk: string) => {
        if (chunk && !callbacks.withManagedProvider) {
          stderrTail = appendStderrTail(stderrTail, chunk);
          lastStderrTail = stderrTail;
          const preview = truncateLogText(chunk, {
            maxChars: 1200,
            headChars: 900,
            tailChars: 180,
          });
          this.logger.debug(
            `[${this.sessionId}] ACP agent stderr (${chunk.length} chars): ${preview}`
          );
        }
      });

      if (!agentProcess.stdin) {
        throw new Error('Agent process stdin is not available');
      }
      if (!agentProcess.stdout) {
        throw new Error('Agent process stdout is not available');
      }
      const startupMonitor = createAcpStartupMonitor(agentProcessHandle, {
        sessionId: this.sessionId,
        command: callbacks.command,
        args: callbacks.args ?? [],
        getStderrTail: () => stderrTail,
      });
      const externalAbort = createAbortPromise(callbacks.abortSignal);

      const input = createStdinWritableStream(agentProcess.stdin);
      const output = createStdoutReadableStream(agentProcess.stdout);
      const stream = ndJsonStream(input, output);
      this.logger.debug(`[${this.sessionId}] ndJsonStream created, calling createAcpClient`);
      let client: AgentClient;
      let usageState: 'starting' | 'active' | 'failed' = 'starting';
      const pendingUsage: Parameters<CreateAgentConfig['onUsageUpdate']>[] = [];
      let acpSessionId: ACPSessionId;
      let acpCapabilities: AcpCapabilitiesResult;
      try {
        const started = await createAcpClient({
          stream,
          workdir: this.getWorkdir(),
          resolveWorktreeProject: callbacks.resolveWorktreeProject,
          resolveAdditionalDirectories: callbacks.resolveAdditionalDirectories,
          logger: this.logger,
          terminalManager: this.terminalManager,
          agentConfig: {
            cliType: callbacks.cliType,
            agentType: callbacks.agentType,
          },
          modelId: this.config.modelId,
          configOptionValues: this.config.configOptionValues,
          systemPrompt: this.config.systemPrompt,
          botTools: this.config.exposeBotTools,
          memoryTools:
            this.config.exposeBotTools !== 'none' && isLodyMemoryBinding(this.config.memory),
          launcher,
          workspaceId: this.config.workspaceId,
          machineId: this.config.machineId as MachineId,
          resumeSessionId: callbacks.resumeSessionId,
          forkSessionId: callbacks.forkSessionId,
          forkSessionTurnId: callbacks.forkSessionTurnId,
          onStartupStage: (event) => {
            if (event.type === 'initialize_end') {
              markRuntimeReady?.();
            }
            callbacks.onStartupStage?.(event);
          },
          onUpdateMessage: callbacks.onUpdateMessage,
          onRequestPermission: callbacks.onRequestPermission,
          onUsageUpdate: (usage, accountingId) => {
            if (usageState === 'starting') pendingUsage.push([usage, accountingId]);
            else if (usageState === 'active' && usage.sessionId === acpSessionId)
              callbacks.onUsageUpdate(usage, accountingId);
          },
          onContextWindowUsageUpdate: callbacks.onContextWindowUsageUpdate,
          onRateLimitUpdate: callbacks.onRateLimitUpdate,
          onPromptSuggestion: callbacks.onPromptSuggestion,
          onThreadGoalUpdated: callbacks.onThreadGoalUpdated,
          onThreadGoalCleared: callbacks.onThreadGoalCleared,
          onSessionTitleUpdate: callbacks.onSessionTitleUpdate,
          onNativeWorkChanged: (work) => {
            if (
              usageState === 'active' &&
              this.agentProcess === agentProcessHandle &&
              this.agentClient === client
            )
              callbacks.onNativeWorkChanged?.(work);
          },
          onAgentWarning: callbacks.onAgentWarning,
          loadExternalMcpServers: callbacks.loadExternalMcpServers,
          onExternalMcpServersMounted: (mount) => {
            this.mcpMount = mount;
          },
          onImageGenerationBegin: callbacks.onImageGenerationBegin,
          onImageGenerationEnd: callbacks.onImageGenerationEnd,
          onWriteTextFile: callbacks.onWriteTextFile,
          sessionId: this.sessionId,
          startupTimeouts,
          startupAbort: externalAbort
            ? Promise.race([startupMonitor.abortPromise, externalAbort.promise])
            : startupMonitor.abortPromise,
        });
        client = started.client;
        acpSessionId = started.acpSessionId;
        acpCapabilities = normalizeAcpSessionCapabilities(started.sessionResponse, {
          sessionFork: started.client.supportsSessionFork(),
          sessionTitle: started.client.supportsSessionTitleGeneration(),
          systemPrompt: started.client.supportsSystemPrompt(),
          rateLimits: started.client.getRateLimitsCapability(),
          acknowledgedSteer: started.client.supportsAcknowledgedSteer(),
          steerConfigPolicy: started.client.getAcknowledgedSteerCapability?.()?.configPolicy,
          goalActions: started.client.getGoalCapability()?.actions.slice(),
          agent: { cliType: this.config.agentCliType, agentType: this.config.agentType },
        });
      } catch (error) {
        usageState = 'failed';
        pendingUsage.length = 0;
        const startupError = startupMonitor.resolveError(error);
        // The agent process died before startup completed (the startup monitor
        // surfaces async ENOENT/EACCES/early-exit here). Protocol-level failures
        // are captured inside AgentClient.startSession; only spawn-level monitor
        // errors are reported here to avoid double-counting.
        if (
          startupError instanceof AcpStartupProcessExitError ||
          startupError instanceof AcpStartupProcessError
        ) {
          captureAcpSpawnFailed({
            ...spawnAnalyticsProps,
            reason: classifyCliSpawnReason(startupError),
          });
        }
        throw startupError;
      } finally {
        startupMonitor.dispose();
        externalAbort?.dispose();
      }
      this.logger.debug(
        `[${this.sessionId}] createAcpClient returned (acpSessionId=${acpSessionId})`
      );
      this.acpSessionId = acpSessionId;
      this.agentClient = client;
      this.acpCapabilities = acpCapabilities;
      usageState = 'active';
      if (this.agentProcess === agentProcessHandle)
        callbacks.onNativeWorkChanged?.(client.getNativeWork());
      for (const [usage, accountingId] of pendingUsage) {
        if (usage.sessionId === acpSessionId) callbacks.onUsageUpdate(usage, accountingId);
      }
      pendingUsage.length = 0;
      this.logger.debug(`[${this.sessionId}] ACP agent process started, returning acpSessionId`);
      return acpSessionId;
    };

    const startAttempt = async (retry: boolean): Promise<string> =>
      await withAcpSessionStartSlot(
        {
          label: this.sessionId,
          logger: this.logger,
          abortSignal: callbacks.abortSignal,
        },
        async () => {
          if (retry) await callbacks.revalidateManagedCodexProfile?.();
          return await runNpxStartupWithRecovery({
            command: callbacks.command,
            args: callbacks.args ?? [],
            env,
            logger: this.logger,
            logPrefix: `[${this.sessionId}]`,
            signal: callbacks.abortSignal,
            attempt: ({ startupTimeouts, markRuntimeReady }) =>
              attemptCreateAgent(startupTimeouts, markRuntimeReady),
            cleanupFailedAttempt,
            getStderrTail: () => lastStderrTail,
          });
        }
      );
    try {
      const result = await runCodexRefreshStartupWithRetry({
        attempt: () => startAttempt(false),
        retryAttempt: callbacks.revalidateManagedCodexProfile
          ? () => startAttempt(true)
          : undefined,
        cleanupFailedAttempt,
        abortSignal: callbacks.abortSignal,
        onRetry: () =>
          this.logger.warn(
            `[${this.sessionId}] Retrying Codex session startup after refresh contention`
          ),
      });
      established = true;
      if (!this.agentProcess) await this.cleanupExternalMcpServers(releaseMcp);
      return result;
    } catch (error) {
      await cleanupFailedAttempt();
      await this.cleanupExternalMcpServers(releaseMcp);
      throw error;
    }
  }

  private async cleanupExternalMcpServers(release = this.releaseExternalMcpServers): Promise<void> {
    await release?.();
    if (this.releaseExternalMcpServers === release) this.releaseExternalMcpServers = undefined;
  }

  async validateMcpRequester(userId: string): Promise<void> {
    if (!this.config.mcpServerIds?.length || userId === this.config.requesterUserId) return;
    await this.terminate(true);
    throw new Error(
      'The MCP user changed. Start a new turn to use this user’s local authorization.'
    );
  }

  getAcpCapabilities(): AcpCapabilitiesResult | null {
    return this.acpCapabilities;
  }

  getAcpCapabilitySourceVersion(): string | null {
    return this.acpCapabilitySourceVersion;
  }

  private runCommand(
    command: string,
    args: string[],
    workdir: string,
    isAI: boolean
  ): Promise<string> {
    const env = this.buildShellEnv();
    this.logger.debug(
      `[${this.sessionId}] Executing command: ${command} args=${JSON.stringify(args)}`
    );

    return new Promise<string>((resolve, reject) => {
      void this.sandbox
        .spawn(command, args, {
          cwd: workdir,
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
          // The command's output IS the result here, and spawn() can return the
          // handle long after a short command already exited (the daemon's event
          // loop stalls under load). Without this, `git branch --show-current`
          // resolves to '' and reads as "no branch" instead of "exec failed".
          captureOutput: true,
        })
        .then((processHandle) => {
          const child = processHandle.child;
          this.logger.debug(
            `[${this.sessionId}] Spawned process PID: ${child.pid} with command: ${command}`
          );

          this.activeProcess = processHandle;

          // Accumulate raw buffers to avoid issues with multi-byte characters split across chunks.
          // Decoding happens at the end when the stream is complete.
          const stdoutChunks: Buffer[] = [];
          const stderrChunks: Buffer[] = [];

          const parser = isAI ? new JsonLinesParser() : null;
          if (parser) {
            parser.on('data', this.handleParserData);
            parser.on('error', this.handleParserError);
          }

          processHandle.onStdout((chunk: Buffer) => {
            stdoutChunks.push(chunk);
            if (parser) {
              // Parser expects string data - use toString for streaming JSON parsing
              // JSON content from AI should be ASCII/UTF-8 safe
              parser.write(chunk.toString());
            }
          });

          // why git clone info is sent to stderr?
          processHandle.onStderr((chunk: Buffer) => {
            stderrChunks.push(chunk);
            const stderrText = chunk.toString();
            this.logger.debug(
              `[${this.sessionId}] Shell stderr (${stderrText.length} chars): ${truncateLogText(
                stderrText,
                {
                  maxChars: 1200,
                  headChars: 900,
                  tailChars: 180,
                }
              )}`
            );
          });

          let timedOut = false;
          const observation =
            !isAI &&
            command === 'git' &&
            ([
              'status',
              'diff',
              'rev-parse',
              'rev-list',
              'merge-base',
              'ls-files',
              'log',
              'show',
            ].includes(args[0] ?? '') ||
              (args[0] === 'branch' && args[1] === '--show-current'));
          const timeout = observation
            ? setTimeout(() => {
                timedOut = true;
                this.logger.warn(
                  `[${this.sessionId}] Git observation timed out after ${TURN_BUDGETS.gitObservationMs}ms`
                );
                void processHandle.terminate(true).then(
                  () => {
                    cleanup();
                    reject(
                      new CommandTimedOut({
                        command: 'git',
                        message: `Git observation timed out after ${TURN_BUDGETS.gitObservationMs}ms`,
                      })
                    );
                  },
                  (error: unknown) => {
                    cleanup();
                    reject(error);
                  }
                );
              }, TURN_BUDGETS.gitObservationMs)
            : undefined;
          const cleanup = () => {
            clearTimeout(timeout);
            if (this.activeProcess === processHandle) this.activeProcess = null;
            if (parser) {
              parser.end();
              parser.removeListener('data', this.handleParserData);
              parser.removeListener('error', this.handleParserError);
            }
          };

          processHandle.onClose((code: number | null, signal: NodeJS.Signals | null) => {
            if (timedOut) return;
            cleanup();
            void processHandle
              .inspectExit(code, signal)
              .then(async (violation) => {
                if (violation) {
                  const error = createSessionResourceLimitError(this.sessionId, violation);
                  void this.handleResourceLimitExceeded(error);
                  reject(error);
                  return;
                }

                const exitCode = code ?? 0;

                // Decode accumulated buffers now that stream is complete.
                // This avoids issues with multi-byte characters split across chunks.
                const stdoutBuffer = Buffer.concat(stdoutChunks);
                const stderrBuffer = Buffer.concat(stderrChunks);
                const stdout = decodeBuffer(stdoutBuffer);
                const stderr = decodeBuffer(stderrBuffer);

                if (!isAI) {
                  if (stdoutBuffer.length > 0) {
                    this.logger.debug(
                      `[${this.sessionId}] Command stdout captured (${stdoutBuffer.length} bytes)`
                    );
                  }
                  if (stderrBuffer.length > 0) {
                    this.logger.debug(
                      `[${this.sessionId}] Command stderr captured (${stderrBuffer.length} bytes)`
                    );
                  }
                  // exec() resolves with stdout regardless of exit status, so a
                  // failed command otherwise looks exactly like an empty one.
                  if (exitCode !== 0 || signal !== null) {
                    this.logger.debug(
                      `[${this.sessionId}] Command failed: ${command} exitCode=${exitCode} signal=${signal} stdoutBytes=${stdoutBuffer.length}`
                    );
                  }
                }
                if (isAI) {
                  await this.credentials.release();
                  this.emit('exit', { sessionId: this.sessionId, exitCode });
                }
                // stderr is decoded but not used in return value (only logged above)
                void stderr;
                resolve(stdout);
              })
              .catch((error: unknown) => {
                reject(error);
              });
          });

          processHandle.onError((error) => {
            if (timedOut) return;
            cleanup();
            reject(error);
          });
        })
        .catch((error: unknown) => {
          reject(error);
        });
    });
  }

  //
  private async handleResourceLimitExceeded(error: Error): Promise<void> {
    if (this.status === 'failed' || this.status === 'terminated') {
      return;
    }

    this.status = 'failed';
    this.logger.error(`[${this.sessionId}] ${error.message}`);
    this.emit('error', { sessionId: this.sessionId, error });

    try {
      await this.terminate(true);
    } catch (terminateError) {
      this.logger.debug(
        `[${
          this.sessionId
        }] Failed to terminate session after resource limit violation: ${formatErrorMessage(
          terminateError
        )}`
      );
    }
  }
  private emitOutput(data: string): void {
    const output: SessionOutputEvent = {
      sessionId: this.sessionId,
      data,
      timestamp: new Date(),
    };
    this.emit('output', output);
  }
}
