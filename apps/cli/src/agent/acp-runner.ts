import { parseAntigravityCliQuota, isAntigravityBuiltinAgent } from './antigravity-quota';
import {
  initializeAndQueryAcpRateLimits,
  initializeAndSetStandaloneSessionArchived,
  type StandaloneSessionArchiveResult,
} from './drivers/extensions/lody-extensions';
import {
  createProtocolVersionCacheStore,
  type ProtocolVersionCacheKey,
  type ProtocolVersionCacheStore,
} from './drivers/negotiate-connection';
import { platformLayer, toShared } from '@/platform/process-options';
import { Effect } from 'effect';
import { z } from 'zod';
import { prepareDeepSeekNodeEnvironment } from './deepseek-system-node';
import type { ChildProcess } from 'child_process';
import os from 'os';
import path from 'path';
import * as fs from 'fs';
import {
  ndJsonStream,
  type Stream,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
} from './drivers/protocol-driver';
import { v4 as uuidV4 } from 'uuid';

import { rootLogger, type Logger } from '@/utils/logger';
import { formatErrorMessage } from '@/utils/format-error';
import {
  ProcessCleanupFailed,
  childTree,
  terminateTree,
  waitUntilGone,
  runCommandOk,
  resolveCommandFromPath,
  runPromiseSquashedLegacy,
  startProcessLegacy,
  terminateChildTreeLegacy,
} from '@lody/shared/node/process';
import { withSpawn } from '@/platform/process-options';

import type { NodeProcessApi } from '@lody/shared/node/process';
import type { TerminalManager } from '@/session/terminal-manager';
import {
  AgentClient,
  type AgentClientOptions,
  type AcpWriteTextFileEvidence,
  type AgentSessionWarning,
  type ImageGenerationBeginEvent,
  type ImageGenerationEndEvent,
  type AcpStartupStageEvent,
  type AcpStartupTimeoutOptions,
} from './agent-client';
import { scrubInheritedClaudeAuthEnv, shouldScrubClaudeAuthEnv } from './claude-env-conflict';
import { getLoginShellEnvLegacy } from './login-shell-env';
import {
  mergeACPProcessEnv,
  mergeLoginShellEnv,
  resolveACPProcessLaunch,
  resolveACPProcessLaunchAsync,
  withDefaultAcpPathEntries,
  type ResolvedACPProcessLaunch,
} from './setting';
import type { ManagedRuntimeProgressCallback } from '@/agent/managed-agent-runtime';
import type {
  ACPSessionId,
  AcpSessionNotification,
  AgentConfigCliType,
  BuiltinRuntimeOverrides,
  CustomAcpLaunchSpec,
  MachineId,
  MessageContent,
  SessionContextWindowUsage,
  SessionId,
  WorkspaceId,
} from '@lody/shared';

import { createStdinWritableStream, createStdoutReadableStream } from '@/utils/stream';
import type {
  LodyPromptSuggestion,
  RateLimitsSnapshot,
  SessionUsageUpdate,
} from 'acp-extension-core';
import {
  appendStderrTail,
  AcpStartupProcessError,
  AcpStartupProcessExitError,
  createAcpStartupMonitor,
} from './acp-startup-monitor';
import { withLodyNpmCacheForNpx } from './npx-cache';
import { resolveDeepSeekHarnessSpawn } from './deepseek-harness-runtime';
import {
  runNpxStartupWithRecovery,
  type NpxRuntimeProgressCallback,
} from './acp-npx-startup-policy';
import { truncateLogText } from '@/utils/log-format';
import {
  type AcpLauncher,
  captureAcpSpawnFailed,
  classifyCliSpawnReason,
  resolveAcpLauncher,
} from './acp-analytics';
import {
  resolveElectronRunAsNodeEnv,
  withoutElectronBootstrapCredentials,
} from '@/electron-bootstrap-env';
import { ACP_STARTUP_QUEUE_WAIT_TIMEOUT_MS } from '@lody/shared/acp-startup-budget';
import { withLoopbackNoProxy } from '@lody/shared/proxy-env';
import { withAcpSessionStartSlot } from './acp-session-start-gate';

export type CreateAcpClientOptions = {
  resolveWorktreeProject?: AgentClientOptions['resolveWorktreeProject'];
  resolveAdditionalDirectories?: AgentClientOptions['resolveAdditionalDirectories'];
  stream: Stream;
  workdir: string;
  logger: Logger;
  terminalManager: TerminalManager;
  agentConfig?: {
    cliType: AgentConfigCliType;
    agentType: string;
  };
  modelId?: AgentClientOptions['modelId'];
  configOptionValues?: AgentClientOptions['configOptionValues'];
  systemPrompt?: AgentClientOptions['systemPrompt'];
  botTools?: AgentClientOptions['botTools'];
  memoryTools?: AgentClientOptions['memoryTools'];
  /** Launcher family (npx/uvx/local) for ACP startup analytics; non-PII. */
  launcher?: AcpLauncher;
  resumeSessionId?: ACPSessionId;
  forkSessionId?: ACPSessionId;
  /** Provider-native turn id selected as the source boundary for a turn-addressed fork. */
  forkSessionTurnId?: string;
  /**
   * Overrides terminal capability advertisement. Builtin Grok defaults to false so its
   * adapter uses the native local runner; other agents default to true.
   */
  terminalEnabled?: boolean;
  discoverAuthenticationMethods?: boolean;
  probeOptionsOnly?: boolean;
  versionCache?: ProtocolVersionCacheStore;
  agentVersionKey?: string;
  workspaceId?: WorkspaceId;
  machineId?: MachineId;
  onStartupStage?: (event: AcpStartupStageEvent) => void;
  onUpdateMessage(message: AcpSessionNotification): void;
  onRequestPermission: AgentClientOptions['onRequestPermission'];
  onUsageUpdate?(usage: SessionUsageUpdate, accountingId?: string): void;
  onContextWindowUsageUpdate?(usage: SessionContextWindowUsage): void;
  onRateLimitUpdate?(snapshot: RateLimitsSnapshot): void;
  onPromptSuggestion?(suggestion: LodyPromptSuggestion): void;
  onThreadGoalUpdated?(goal: Extract<MessageContent, { type: 'goal' }>): void;
  onThreadGoalCleared?(threadId: string): void;
  onSessionTitleUpdate?(title: string): void;
  onNativeWorkChanged?(work: import('./agent-client').NativeAgentWork): void;
  onAgentWarning?(warning: AgentSessionWarning): void;
  loadExternalMcpServers?: AgentClientOptions['loadExternalMcpServers'];
  onExternalMcpServersMounted?: AgentClientOptions['onExternalMcpServersMounted'];
  onImageGenerationBegin?(event: ImageGenerationBeginEvent): void;
  onImageGenerationEnd?(event: ImageGenerationEndEvent): void;
  onWriteTextFile?(event: AcpWriteTextFileEvidence): void | Promise<void>;
  sessionId?: SessionId;
  startupTimeouts?: AcpStartupTimeoutOptions;
  startupAbort?: Promise<never>;
};

export const daemonProtocolVersionCache: ProtocolVersionCacheStore =
  createProtocolVersionCacheStore();

export const createAcpClient = async (options: CreateAcpClientOptions) => {
  const sessionId = options.sessionId ?? (uuidV4() as SessionId);
  options.logger.debug(`[${sessionId}] createAcpClient: creating AgentClient`);
  const effectiveVersionCache = options.versionCache ?? daemonProtocolVersionCache;
  const client = new AgentClient({
    logger: options.logger,
    sessionId,
    workspaceId: options.workspaceId,
    machineId: options.machineId,
    terminalManager: options.terminalManager,
    agentConfig: options.agentConfig,
    modelId: options.modelId,
    configOptionValues: options.configOptionValues,
    systemPrompt: options.systemPrompt,
    botTools: options.botTools,
    memoryTools: options.memoryTools,
    resolveWorktreeProject: options.resolveWorktreeProject,
    resolveAdditionalDirectories: options.resolveAdditionalDirectories,
    launcher: options.launcher,
    terminalEnabled: options.terminalEnabled,
    discoverAuthenticationMethods: options.discoverAuthenticationMethods,
    probeOptionsOnly: options.probeOptionsOnly,
    versionCache: effectiveVersionCache,
    agentVersionKey: options.agentVersionKey,
    onStartupStage: options.onStartupStage,
    onUpdateMessage: options.onUpdateMessage,
    onRequestPermission: options.onRequestPermission,
    onUsageUpdate: options.onUsageUpdate,
    onContextWindowUsageUpdate: options.onContextWindowUsageUpdate,
    onRateLimitUpdate: options.onRateLimitUpdate,
    onPromptSuggestion: options.onPromptSuggestion,
    onThreadGoalUpdated: options.onThreadGoalUpdated,
    onThreadGoalCleared: options.onThreadGoalCleared,
    onSessionTitleUpdate: options.onSessionTitleUpdate,
    onNativeWorkChanged: options.onNativeWorkChanged,
    onAgentWarning: options.onAgentWarning,
    loadExternalMcpServers: options.loadExternalMcpServers,
    onExternalMcpServersMounted: options.onExternalMcpServersMounted,
    onImageGenerationBegin: options.onImageGenerationBegin,
    onImageGenerationEnd: options.onImageGenerationEnd,
    onWriteTextFile: options.onWriteTextFile,
  });
  options.logger.debug(`[${sessionId}] createAcpClient: AgentClient created, calling startSession`);
  let sessionResponse: Awaited<ReturnType<AgentClient['startSession']>>;
  try {
    sessionResponse = await client.startSession(
      options.stream,
      options.workdir,
      options.resumeSessionId,
      options.startupTimeouts,
      options.startupAbort,
      options.forkSessionId,
      options.forkSessionTurnId
    );
  } catch (error) {
    await client.shutdownRuntime().catch(() => {});
    throw error;
  }
  options.logger.debug(
    `[${sessionId}] createAcpClient: startSession returned (acpSessionId=${sessionResponse.sessionId})`
  );
  return { client, acpSessionId: sessionResponse.sessionId as ACPSessionId, sessionResponse };
};

/**
 * Terminate a child from `spawnAcpProcess` together with everything it
 * started: SIGTERM to its process group (tree on Windows), `exitTimeoutMs` of
 * grace, SIGKILL, then a bounded wait. Rejects with `TerminationFailed` when
 * the tree cannot be proven gone.
 *
 * TEMPORARY facade: auxiliary ACP agents become scoped processes once the
 * ACP connection layer is an Effect.
 */
const sorbetConnectorProcesses = new WeakSet<ChildProcess>();

/** Sorbet's stdio connector may cold-start one shared detached service on Windows. */
const isSorbetStdioConnector = (
  cliType: AgentConfigCliType,
  agentType: string,
  args: readonly string[]
): boolean =>
  cliType === 'builtin' &&
  agentType === 'sorbet' &&
  args.some((arg) => arg.endsWith('stdio-cli.js'));

const WINDOWS_STDIN_EOF_GRACE_MS = 1_500;

function withoutPiExtensions(
  runtimeOverrides: BuiltinRuntimeOverrides | undefined
): BuiltinRuntimeOverrides | undefined {
  if (!runtimeOverrides?.piExtensions?.length) return runtimeOverrides;
  const { piExtensions: _omitted, ...rest } = runtimeOverrides;
  return rest;
}

export async function terminateAcpProcessTree(
  child: ChildProcess,
  options: {
    logger: Logger;
    sessionLabel: string;
    exitTimeoutMs: number;
    /** Skip SIGTERM: for probes whose output no longer matters. */
    force?: boolean;
    nodeProcess?: NodeProcessApi;
  }
): Promise<void> {
  if (sorbetConnectorProcesses.has(child)) {
    await closeSorbetConnector(child, options.nodeProcess);
    return;
  }
  // Deliver stdin EOF before signalling the process group so stdio ACP adapters
  // that stop child runtimes on `stdin` close (e.g. codex-acp, acp-extension-pi)
  // begin graceful teardown immediately instead of waiting out the SIGTERM grace window.
  let endedStdin = false;
  try {
    const stdin = child.stdin;
    if (stdin && !stdin.destroyed && !stdin.writableEnded && stdin.writable) {
      stdin.end();
      endedStdin = true;
    }
  } catch {
    /** Best-effort EOF before process-group termination. */
  }
  const platform = options.nodeProcess?.platform ?? process.platform;
  let remainingGraceMs = options.force ? 0 : options.exitTimeoutMs;
  // On Windows, a graceful `taskkill /PID <pid> /T` fails immediately (255/128)
  // on windowless Node/Electron adapters and their children, escalating straight
  // to `/F` with zero grace. Give a clean `stdin` EOF exit a bounded window
  // first so adapters like `acp-extension-pi` can shut down their child cleanly.
  if (platform === 'win32' && !options.force && endedStdin && remainingGraceMs > 0) {
    const eofGraceMs = Math.min(remainingGraceMs, WINDOWS_STDIN_EOF_GRACE_MS);
    const exitedOnEof = await runPromiseSquashedLegacy(
      waitUntilGone(childTree(child), eofGraceMs),
      options.nodeProcess ? toShared({ nodeProcess: options.nodeProcess }) : undefined
    );
    if (exitedOnEof) {
      return;
    }
    remainingGraceMs = Math.max(0, remainingGraceMs - eofGraceMs);
  }
  await terminateChildTreeLegacy(
    child,
    {
      graceMs: remainingGraceMs,
      killWaitMs: options.exitTimeoutMs,
      processGroup: true,
    },
    toShared({
      logger: options.logger,
      logPrefix: `[${options.sessionLabel}]`,
      nodeProcess: options.nodeProcess,
    })
  );
}

export type SpawnAcpProcessOptions = {
  cliType: AgentConfigCliType;
  agentType: string;
  customAcp?: CustomAcpLaunchSpec;
  runtimeOverrides?: BuiltinRuntimeOverrides;
  magpieGatewayUrl?: string;
  workdir: string;
  env: NodeJS.ProcessEnv;
  args?: string[];
  command?: string;
  spawnImpl?: NodeProcessApi['spawn'];
};

export const spawnAcpProcess = (options: SpawnAcpProcessOptions): ChildProcess => {
  // Resolve defaults only when the caller did not already supply both command and
  // args. Binary-distribution agents are resolved asynchronously upstream (they
  // pass explicit command/args here), so we must NOT call the synchronous
  // resolver for them — it throws for binary-only agents.
  let command = options.command;
  let args = options.args;
  if (command === undefined || args === undefined) {
    const launch = resolveACPProcessLaunch({
      cliType: options.cliType,
      agentType: options.agentType,
      customAcp: options.customAcp,
      runtimeOverrides: options.runtimeOverrides,
      magpieGatewayUrl: options.magpieGatewayUrl,
    });
    command = command ?? launch.command;
    args = args ?? launch.args;
  }
  const executable = resolveDeepSeekHarnessSpawn({
    command,
    args,
    env: options.env,
    workdir: options.workdir,
  });

  // Its own process group on POSIX (a tree rooted at it on Windows), so
  // `terminateAcpProcessTree` reaches everything the agent starts.
  return startProcessLegacy(
    {
      command: executable.command,
      args: executable.args,
      options: {
        cwd: options.workdir,
        env: resolveElectronRunAsNodeEnv(executable.command, options.env),
        stdio: ['pipe', 'pipe', 'pipe'],
      },
      processGroup: true,
      // A kill-on-close Job Object would kill the shared service a Sorbet
      // connector cold-started for its other sessions; EOF and root-PID-only
      // fallback own this connector instead.
      ...(isSorbetStdioConnector(options.cliType, options.agentType, args)
        ? { singleProcessOnly: true }
        : {}),
    },
    toShared(withSpawn(options.spawnImpl))
  ).child;
};

export type StartLocalAcpAgentOptions = {
  managedProfile?: ManagedProfileExecution;
  cliType: AgentConfigCliType;
  agentType: string;
  customAcp?: CustomAcpLaunchSpec;
  runtimeOverrides?: BuiltinRuntimeOverrides;
  agentConfigId?: string;
  magpieGatewayUrl?: string;
  workdir: string;
  env?: NodeJS.ProcessEnv;
  /**
   * User-configured env vars from the Agent Config (before merging with
   * `process.env`), used to scrub conflicting Claude auth/routing vars
   * contributed by the login shell.
   */
  userExplicitEnv?: Record<string, string>;
  logger: Logger;
  terminalManager: TerminalManager;
  /** Set to false to disable terminal capability advertisement. Defaults to true. */
  terminalEnabled?: boolean;
  discoverAuthenticationMethods?: boolean;
  probeOptionsOnly?: boolean;
  versionCache?: ProtocolVersionCacheStore;
  onUsageUpdate?: CreateAcpClientOptions['onUsageUpdate'];
  onContextWindowUsageUpdate?: CreateAcpClientOptions['onContextWindowUsageUpdate'];
  onUpdateMessage(message: AcpSessionNotification): void;
  onRequestPermission: AgentClientOptions['onRequestPermission'];
  onManagedRuntimeProgress?: ManagedRuntimeProgressCallback;
  onNpxRuntimeProgress?: NpxRuntimeProgressCallback;
  onStartupStage?: CreateAcpClientOptions['onStartupStage'];
  signal?: AbortSignal;
  extraArgs?: string[];
  spawnImpl?: NodeProcessApi['spawn'];
};

const CodexConfigOverrideSchema = z.record(z.string(), z.unknown());

function prepareCodexHomeEnv(
  options: Pick<StartLocalAcpAgentOptions, 'cliType' | 'agentType' | 'workdir'>,
  baseEnv: NodeJS.ProcessEnv
): {
  env: NodeJS.ProcessEnv;
  isTitleAgentCodexRun: boolean;
  shouldUseWorkdirCodexHome: boolean;
} {
  const isBuiltinCodex = options.cliType === 'builtin' && options.agentType === 'codex';
  const isTitleAgentCodexRun = isBuiltinCodex && baseEnv.LODY_TITLE_AGENT === '1';
  const shouldUseWorkdirCodexHome =
    isBuiltinCodex && !baseEnv.CODEX_HOME && (baseEnv.LODY_E2E === '1' || isTitleAgentCodexRun);

  return {
    env: shouldUseWorkdirCodexHome
      ? { ...baseEnv, CODEX_HOME: path.join(options.workdir, '.codex') }
      : baseEnv,
    isTitleAgentCodexRun,
    shouldUseWorkdirCodexHome,
  };
}

function withTitleAgentCodexConfig(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const existingConfig = env.CODEX_CONFIG
    ? CodexConfigOverrideSchema.parse(JSON.parse(env.CODEX_CONFIG))
    : {};

  return {
    ...env,
    CODEX_CONFIG: JSON.stringify({
      ...existingConfig,
      project_doc_max_bytes: 0,
      include_environment_context: false,
      skills: {
        include_instructions: false,
        bundled: { enabled: false },
      },
    }),
  };
}

function copyTitleAgentCodexConfig(sourcePath: string, destinationPath: string): void {
  if (fs.existsSync(sourcePath)) {
    fs.copyFileSync(sourcePath, destinationPath);
  }
}

export const __test__ = {
  copyTitleAgentCodexConfig,
  prepareCodexHomeEnv,
  withTitleAgentCodexConfig,
};

type LocalAcpProtocolOptions = Omit<
  StartLocalAcpAgentOptions,
  'terminalManager' | 'terminalEnabled' | 'onUpdateMessage' | 'onRequestPermission'
>;
type LocalAcpConnectionOptions = Pick<
  CreateAcpClientOptions,
  'stream' | 'startupAbort' | 'launcher' | 'startupTimeouts' | 'onStartupStage'
> & {
  capabilitySourceVersion?: string;
};

export const startLocalAcpAgent = (options: StartLocalAcpAgentOptions) =>
  startLocalAcpProtocol(options, (connection) =>
    createAcpClient({
      ...options,
      ...connection,
      agentVersionKey: connection.capabilitySourceVersion,
      agentConfig: { cliType: options.cliType, agentType: options.agentType },
    })
  );

export class AcpQuotaCleanupError extends Error {
  constructor(
    readonly child: ChildProcess,
    cause: unknown
  ) {
    super('Quota ACP process cleanup was not confirmed', { cause });
  }
}

export async function initializeAndReadAcpRateLimits(
  stream: Stream,
  signal?: AbortSignal,
  cache?: {
    versionCache: ProtocolVersionCacheStore;
    cacheKey: ProtocolVersionCacheKey;
  }
) {
  return await initializeAndQueryAcpRateLimits(stream, signal, cache);
}

/** Core queries need no session; builtin Antigravity reads quota via `agy --print /usage`. */
export async function queryLocalAcpRateLimits(options: StartLocalAcpAgentOptions) {
  if (isAntigravityBuiltinAgent(options)) {
    // Never drop account-selecting ACP arguments and accidentally read another account.
    if (options.extraArgs?.length || options.magpieGatewayUrl)
      throw new Error('Antigravity quota is unavailable for custom launch arguments');
    const launch = await resolveACPProcessLaunchAsync({
      ...options,
      onManagedRuntimeProgress: options.onManagedRuntimeProgress,
    });
    const env = withoutElectronBootstrapCredentials(
      mergeACPProcessEnv(
        launch,
        mergeLoginShellEnv(options.env ?? process.env, await getLoginShellEnvLegacy())
      )
    );
    const quotaArgs = ['--print', '/usage', '--output-format', 'json'];
    delete env.ELECTRON_RUN_AS_NODE;
    let quotaChild: ChildProcess | undefined;
    const output = await runPromiseSquashedLegacy(
      runCommandOk({
        command: launch.command,
        args: quotaArgs,
        cwd: os.tmpdir(),
        env,
        timeout: 20_000,
        maxOutputBytes: 65_536,
        onSpawned: (child) => {
          quotaChild = child;
        },
      }).pipe(
        Effect.provide(platformLayer(withSpawn(options.spawnImpl, { logger: options.logger })))
      ),
      { signal: options.signal }
    ).catch((cause: unknown) => {
      if (cause instanceof ProcessCleanupFailed && quotaChild)
        throw new AcpQuotaCleanupError(quotaChild, cause);
      throw cause;
    });
    return parseAntigravityCliQuota(JSON.parse(output.stdout.toString('utf8')));
  }
  const effectiveVersionCache = options.versionCache ?? daemonProtocolVersionCache;
  const started = await startLocalAcpProtocol(
    {
      ...options,
      runtimeOverrides: withoutPiExtensions(options.runtimeOverrides),
    },
    async ({ stream, startupAbort, capabilitySourceVersion }) => {
      const timeoutController = new AbortController();
      const timer = setTimeout(
        () => timeoutController.abort(new Error('Rate-limit query timed out')),
        20_000
      );
      try {
        const cache = capabilitySourceVersion
          ? {
              versionCache: effectiveVersionCache,
              cacheKey: {
                agentIdentityKey: `${options.cliType}:${options.agentType}`,
                versionKey: capabilitySourceVersion,
              },
            }
          : undefined;
        const snapshot = await Promise.race([
          initializeAndReadAcpRateLimits(stream, timeoutController.signal, cache),
          ...(startupAbort ? [startupAbort] : []),
        ]);
        return { snapshot };
      } finally {
        clearTimeout(timer);
      }
    },
    true
  );
  try {
    await terminateAcpProcessTree(started.agentProcess, {
      logger: options.logger,
      sessionLabel: 'provider-rate-limits',
      exitTimeoutMs: 3000,
    });
  } catch (cause) {
    throw new AcpQuotaCleanupError(started.agentProcess, cause);
  }
  return started.snapshot;
}

// The connector can start a shared service on a cold launch. EOF disconnects it;
// fallback signals may target the owned connector PID only, never its Windows process tree.
async function closeSorbetConnector(proxy: ChildProcess, nodeProcess?: NodeProcessApi) {
  try {
    const stdin = proxy.stdin;
    if (stdin && !stdin.destroyed && !stdin.writableEnded && stdin.writable) {
      stdin.end();
    }
  } catch {
    /** Best-effort EOF before PID-only termination. */
  }
  const owned = childTree(proxy);
  await runPromiseSquashedLegacy(
    Effect.gen(function* () {
      if (!(yield* waitUntilGone(owned, 3000)))
        yield* terminateTree(owned, { graceMs: 1000, killWaitMs: 3000 });
    }),
    nodeProcess ? toShared({ nodeProcess }) : undefined
  );
}

export async function runLocalSorbetProviderOperation<T>(
  signal: AbortSignal,
  operation: (stream: Stream) => Promise<T>
): Promise<T> {
  const started = await startLocalAcpProtocol(
    { cliType: 'builtin', agentType: 'sorbet', workdir: os.tmpdir(), logger: rootLogger, signal },
    async ({ stream, startupAbort }) => ({
      result: await Promise.race([operation(stream), ...(startupAbort ? [startupAbort] : [])]),
    }),
    true,
    true,
    undefined,
    closeSorbetConnector
  );
  await closeSorbetConnector(started.agentProcess);
  return started.result;
}

export type SessionArchiveResult = StandaloneSessionArchiveResult;

/** Negotiates only Core, with no session creation, permissions, filesystem or MCP access. */
export async function initializeAndSetAcpSessionArchived(
  stream: Stream,
  options: {
    nativeSessionId: string;
    archived: boolean;
    shouldApply: () => Promise<boolean>;
    signal?: AbortSignal;
    versionCache?: ProtocolVersionCacheStore;
    cacheKey?: ProtocolVersionCacheKey;
  }
): Promise<SessionArchiveResult> {
  return await initializeAndSetStandaloneSessionArchived(stream, options);
}

export async function setLocalAcpSessionArchived(
  options: Omit<LocalAcpProtocolOptions, 'workdir'> & {
    nativeSessionId: string;
    archived: boolean;
    shouldApply: () => Promise<boolean>;
  }
): Promise<SessionArchiveResult> {
  const signal = options.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(30_000)])
    : AbortSignal.timeout(30_000);
  signal.throwIfAborted();
  const effectiveVersionCache = options.versionCache ?? daemonProtocolVersionCache;
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-session-archive-'));
  try {
    const started = await startLocalAcpProtocol(
      {
        ...options,
        runtimeOverrides: withoutPiExtensions(options.runtimeOverrides),
        workdir,
        signal,
      },
      async ({ stream, startupAbort, capabilitySourceVersion }) => ({
        result: await Promise.race([
          initializeAndSetAcpSessionArchived(stream, {
            ...options,
            signal,
            ...(capabilitySourceVersion
              ? {
                  versionCache: effectiveVersionCache,
                  cacheKey: {
                    agentIdentityKey: `${options.cliType}:${options.agentType}`,
                    versionKey: capabilitySourceVersion,
                  },
                }
              : {}),
          }),
          ...(startupAbort ? [startupAbort] : []),
        ]),
      }),
      true
    );
    await terminateAcpProcessTree(started.agentProcess, {
      logger: options.logger,
      sessionLabel: 'session-archive',
      exitTimeoutMs: 3000,
    });
    return started.result;
  } finally {
    fs.rmSync(workdir, { recursive: true, force: true });
  }
}

/** Resolve local prerequisites against the same environment the adapter will inherit. */
export async function prepareAcpProcessEnvironmentLegacy(
  launch: Omit<ResolvedACPProcessLaunch, 'env'> & { env?: NodeJS.ProcessEnv },
  env: NodeJS.ProcessEnv,
  options: { logger?: Logger; signal?: AbortSignal; cwd?: string } = {}
): Promise<NodeJS.ProcessEnv> {
  if (launch.requiredUserCli) {
    const executable =
      process.platform === 'win32' ? `${launch.requiredUserCli}.exe` : launch.requiredUserCli;
    const resolved = resolveCommandFromPath(executable, { env });
    if (!resolved || (process.platform === 'win32' && !resolved.toLowerCase().endsWith('.exe'))) {
      throw new Error(
        `Required CLI '${launch.requiredUserCli}' is not installed on PATH. Install it on the execution machine and retry.`
      );
    }
  }
  if (!launch.env?.LODY_DSH_NODE_ARGS) return env;
  return runPromiseSquashedLegacy(
    prepareDeepSeekNodeEnvironment(env, options.cwd).pipe(
      Effect.provide(platformLayer({ logger: options.logger }))
    ),
    { signal: options.signal }
  );
}

async function startLocalAcpProtocol<T>(
  options: LocalAcpProtocolOptions,
  startClient: (options: LocalAcpConnectionOptions) => Promise<T>,
  retainCleanupFailure = false,
  sensitiveOutput = false,
  safeOfflineBeforeInitialization?: () => boolean,
  cleanupOnFailure?: (child: ChildProcess) => Promise<void>
) {
  options.signal?.throwIfAborted();
  // Async resolve so registry agents distributed as a platform binary are
  // downloaded/unpacked on demand before spawn (no-op for builtin/npx/uvx/local).
  const launch = await resolveACPProcessLaunchAsync({
    cliType: options.cliType,
    agentType: options.agentType,
    customAcp: options.customAcp,
    runtimeOverrides: options.runtimeOverrides,
    agentConfigId: options.agentConfigId,
    magpieGatewayUrl: options.magpieGatewayUrl,
    env: options.env,
    extraArgs: options.extraArgs,
    onManagedRuntimeProgress: options.onManagedRuntimeProgress
      ? (event) => {
          if (!options.signal?.aborted) {
            options.onManagedRuntimeProgress?.(event);
          }
        }
      : undefined,
    signal: options.signal,
  });
  options.signal?.throwIfAborted();
  const launcher: AcpLauncher = resolveAcpLauncher(launch.command);
  const spawnAnalyticsProps = {
    cliType: options.cliType,
    agentType: options.agentType,
    launcher,
    isResume: false,
  };

  const baseEnv = withoutElectronBootstrapCredentials(
    options.managedProfile
      ? buildProfileEnvironment(options.managedProfile, options.env ?? process.env)
      : (options.env ?? process.env)
  );
  // Codex CLI reads config from `~/.codex` by default. E2E and title-agent runs use a temporary,
  // repo-local Codex home so their rollout/history state stays isolated. A title agent copies the
  // user's config into that home because custom model-provider routing and authentication must stay
  // together; title-specific restrictions are then applied through the adapter's per-session
  // CODEX_CONFIG overlay.
  //
  // Docs: Codex checks the "Codex home" dir (default `~/.codex`, overridable with `CODEX_HOME`)
  // for `config.toml` and other profile state.
  const { env, isTitleAgentCodexRun, shouldUseWorkdirCodexHome } = prepareCodexHomeEnv(
    options,
    baseEnv
  );
  // Spawning ACP agents from a GUI/daemon launch inherits a minimal PATH that
  // omits user tool dirs, so resolve the login-shell env and overlay it before
  // merging the agent-specific env. withDefaultAcpPathEntries still runs as a
  // last-resort fallback for environments where the shell probe yields nothing.
  const loginShellEnv = await getLoginShellEnvLegacy();
  const withLoginShell = mergeLoginShellEnv(env, loginShellEnv);
  const scrubbedEnv =
    shouldScrubClaudeAuthEnv(options.cliType, options.agentType) && options.userExplicitEnv
      ? scrubInheritedClaudeAuthEnv(withLoginShell, options.userExplicitEnv)
      : withLoginShell;
  // withLoopbackNoProxy runs outermost so a proxy contributed by the login
  // shell is covered too: the agent reaches Lody's MCP HTTP host over
  // loopback, and a proxy that intercepts that kills MCP entirely.
  let mergedStartupEnv = withLoopbackNoProxy(
    withoutElectronBootstrapCredentials(
      withLodyNpmCacheForNpx(
        launch.command,
        withDefaultAcpPathEntries(mergeACPProcessEnv(launch, scrubbedEnv), options.agentType)
      )
    )
  );
  // Resolve only after the same shell/provider PATH used by the actual child is ready.
  mergedStartupEnv = await prepareAcpProcessEnvironmentLegacy(launch, mergedStartupEnv, {
    cwd: options.workdir,
    logger: options.logger,
    signal: options.signal,
  });
  /** Desktop launches the CLI under ELECTRON_RUN_AS_NODE; probed/spawned agents are normal Node processes and must not inherit it. */
  delete mergedStartupEnv.ELECTRON_RUN_AS_NODE;
  const envWithAcpStartup = isTitleAgentCodexRun
    ? withTitleAgentCodexConfig(mergedStartupEnv)
    : mergedStartupEnv;

  const keepCodexHome = env.LODY_KEEP_CODEX_HOME === '1';
  const defaultCodexHome = path.join(os.homedir(), '.codex');
  const defaultAuthPath = path.join(defaultCodexHome, 'auth.json');
  const defaultConfigPath = path.join(defaultCodexHome, 'config.toml');
  const localAuthPath = env.CODEX_HOME ? path.join(env.CODEX_HOME, 'auth.json') : null;
  const localConfigPath = env.CODEX_HOME ? path.join(env.CODEX_HOME, 'config.toml') : null;
  // One spawn + startup attempt. Self-contained so the npx self-heal path can retry it
  // cleanly: the codex CODEX_HOME setup/cleanup lives inside, so a failed attempt's
  // teardown does not leak into the retry.
  let lastStderrTail = '';
  let safeOfflineFailure = false;
  const attemptStart = async (
    attemptArgs: readonly string[],
    startupTimeouts?: AcpStartupTimeoutOptions,
    markRuntimeReady?: () => void
  ) => {
    lastStderrTail = '';
    safeOfflineFailure = false;
    options.signal?.throwIfAborted();
    if (shouldUseWorkdirCodexHome) {
      fs.mkdirSync(env.CODEX_HOME!, { recursive: true });
      if (isTitleAgentCodexRun && localConfigPath && fs.existsSync(defaultConfigPath)) {
        copyTitleAgentCodexConfig(defaultConfigPath, localConfigPath);
      }
      // Codex often expects `auth.json` in CODEX_HOME even when running via ACP in tests.
      // Copy it from the user's default Codex home if it exists, then delete it on exit to
      // avoid leaving credentials in temporary directories.
      if (localAuthPath && fs.existsSync(defaultAuthPath) && !fs.existsSync(localAuthPath)) {
        try {
          fs.copyFileSync(defaultAuthPath, localAuthPath);
        } catch {
          // Best-effort: let Codex fail with a clear auth error if copy is not possible.
        }
      }
    }

    const cleanupCodexHome = () => {
      if (!shouldUseWorkdirCodexHome || !env.CODEX_HOME || keepCodexHome) {
        return;
      }
      try {
        fs.rmSync(env.CODEX_HOME, { recursive: true, force: true });
      } catch {
        // ignore
      }
    };

    let agentProcess: ChildProcess;
    let preparedLaunch: PreparedProfileLaunch | undefined;
    try {
      let spawnEnv = envWithAcpStartup;
      let spawnArgs = [...attemptArgs];
      if (options.managedProfile) {
        preparedLaunch = await prepareProfileSpawn(options.managedProfile, envWithAcpStartup, {
          mode: 'acp',
          logger: options.logger,
        });
        spawnEnv = preparedLaunch.env;
        spawnArgs = [...preparedLaunch.prependArgs, ...attemptArgs];
      }
      agentProcess = spawnAcpProcess({
        cliType: options.cliType,
        agentType: options.agentType,
        workdir: options.workdir,
        env: spawnEnv,
        command: launch.command,
        args: spawnArgs,
        spawnImpl: options.spawnImpl,
      });
      if (isSorbetStdioConnector(options.cliType, options.agentType, spawnArgs)) {
        sorbetConnectorProcesses.add(agentProcess);
      }
      preparedLaunch?.recordSpawnedPid(agentProcess.pid);
      agentProcess.once('exit', () => {
        void preparedLaunch?.release();
      });
      agentProcess.once('error', () => {
        void preparedLaunch?.release();
      });
    } catch (error) {
      await preparedLaunch?.release();
      // Synchronous spawn failure (e.g. spawnImpl throws). Async ENOENT/EACCES
      // surface later via the startup monitor and are captured in the catch below.
      cleanupCodexHome();
      captureAcpSpawnFailed({ ...spawnAnalyticsProps, reason: classifyCliSpawnReason(error) });
      throw error;
    }
    agentProcess.once('exit', cleanupCodexHome);
    agentProcess.once('error', cleanupCodexHome);
    options.logger.debug(
      `[acp-startup] spawned ACP process (cliType=${options.cliType} agentType=${options.agentType} workdir=${options.workdir})`
    );

    let sawProtocolOutput = false;
    let sawJsonRpc = false;
    agentProcess.stdout?.on('data', (chunk: Buffer | string) => {
      sawProtocolOutput = true;
      if (sawJsonRpc) return;
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (text.includes('"jsonrpc"')) {
        sawJsonRpc = true;
        markRuntimeReady?.();
      }
    });
    const stderrStream = agentProcess.stderr;
    let stderrTail = '';
    if (stderrStream) {
      stderrStream.setEncoding('utf8');
      stderrStream.on('data', (chunk: string) => {
        if (!chunk) return;
        stderrTail = appendStderrTail(stderrTail, chunk);
        lastStderrTail = stderrTail;
        if (sensitiveOutput) return;
        options.logger.debug(
          `[acp-startup] stderr (${chunk.length} chars): ${truncateLogText(chunk, {
            maxChars: 1200,
            headChars: 900,
            tailChars: 180,
          })}`
        );
      });
    }

    const startupMonitor = createAcpStartupMonitor(
      {
        onExit: (listener) => {
          agentProcess.on('exit', listener);
          return () => {
            agentProcess.off('exit', listener);
          };
        },
        onError: (listener) => {
          agentProcess.on('error', listener);
          return () => {
            agentProcess.off('error', listener);
          };
        },
      },
      {
        sessionId: 'acp-startup',
        command: launch.command,
        args: [...attemptArgs],
        getStderrTail: () => (sensitiveOutput ? '' : stderrTail),
      }
    );

    // Create streams with proper buffering and backpressure handling.
    // See utils/stream.ts for details on race condition and backpressure fixes.
    if (!agentProcess.stdout) {
      throw new Error('Agent process stdout is not available');
    }
    if (!agentProcess.stdin) {
      throw new Error('Agent process stdin is not available');
    }

    const output = createStdoutReadableStream(agentProcess.stdout);
    const input = createStdinWritableStream(agentProcess.stdin);
    const stream = ndJsonStream(input, output);

    let rejectSignalAbort: ((error: DOMException) => void) | undefined;
    const signalAbort = options.signal
      ? new Promise<never>((_resolve, reject) => {
          rejectSignalAbort = reject;
        })
      : null;
    const handleSignalAbort = (): void => {
      rejectSignalAbort?.(new DOMException('ACP startup was cancelled', 'AbortError'));
    };
    options.signal?.addEventListener('abort', handleSignalAbort, { once: true });
    try {
      options.signal?.throwIfAborted();
      options.logger.debug('[acp-startup] creating ACP client');
      const onStartupStage: CreateAcpClientOptions['onStartupStage'] = (event) => {
        if (event.type === 'initialize_end') {
          markRuntimeReady?.();
        }
        options.onStartupStage?.(event);
      };
      const started = await startClient({
        stream,
        launcher,
        startupTimeouts,
        onStartupStage,
        capabilitySourceVersion: launch.capabilitySourceVersion,
        startupAbort: signalAbort
          ? Promise.race([startupMonitor.abortPromise, signalAbort])
          : startupMonitor.abortPromise,
      });
      options.signal?.throwIfAborted();
      return {
        agentProcess,
        ...started,
        capabilitySourceVersion: launch.capabilitySourceVersion,
      };
    } catch (error) {
      const startupError = startupMonitor.resolveError(error);
      // The process died/failed to spawn before startup completed (the startup
      // monitor surfaces async ENOENT/EACCES/early-exit here). Protocol-level
      // failures are captured inside AgentClient.startSession, so only
      // spawn-level monitor errors are reported here to avoid double-counting.
      if (
        startupError instanceof AcpStartupProcessExitError ||
        startupError instanceof AcpStartupProcessError
      ) {
        captureAcpSpawnFailed({
          ...spawnAnalyticsProps,
          reason: classifyCliSpawnReason(startupError),
        });
      }
      // Report a survivor, but keep the startup error: it is why the call failed.
      await (
        cleanupOnFailure
          ? cleanupOnFailure(agentProcess)
          : terminateAcpProcessTree(agentProcess, {
              logger: options.logger,
              sessionLabel: 'acp-startup',
              exitTimeoutMs: 3000,
            })
      ).catch((terminationError: unknown) => {
        if (retainCleanupFailure) throw new AcpQuotaCleanupError(agentProcess, terminationError);
        options.logger.warn(
          `[acp-startup] ACP agent process could not be terminated after a failed start: ${formatErrorMessage(terminationError)}`
        );
      });

      safeOfflineFailure =
        safeOfflineBeforeInitialization?.() === true &&
        !sawProtocolOutput &&
        agentProcess.exitCode !== null &&
        agentProcess.exitCode !== 0 &&
        /npm (?:error|ERR!) code (?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH)/i.test(
          stderrTail
        );
      throw startupError;
    } finally {
      options.signal?.removeEventListener('abort', handleSignalAbort);
      startupMonitor.dispose();
    }
  };

  return await withAcpSessionStartSlot(
    {
      label: `acp-startup:${options.agentType}`,
      logger: options.logger,
      abortSignal: options.signal,
      // This path is a capability refresh or a title run: both sit inside a
      // client-visible budget, and the queue ahead of them emits no progress
      // frame. Without a deadline here that wait is silence the client counts
      // against a machine that has not started working yet. Session restore
      // deliberately has no such bound — see the gate's options.
      waitTimeoutMs: ACP_STARTUP_QUEUE_WAIT_TIMEOUT_MS,
    },
    async () =>
      await runNpxStartupWithRecovery({
        maxAttempts: retainCleanupFailure ? 1 : undefined,
        canRetryOfflineAfterFailure: safeOfflineBeforeInitialization
          ? () => safeOfflineFailure
          : undefined,
        command: launch.command,
        args: launch.args,
        env: envWithAcpStartup,
        logger: options.logger,
        logPrefix: '[acp-startup]',
        signal: options.signal,
        onRuntimeProgress: options.onNpxRuntimeProgress
          ? (event) => {
              if (!options.signal?.aborted) {
                options.onNpxRuntimeProgress?.(event);
              }
            }
          : undefined,
        attempt: ({ args, startupTimeouts, markRuntimeReady }) =>
          attemptStart(args, startupTimeouts, markRuntimeReady),
        getStderrTail: () => lastStderrTail,
      })
  );
}

export type ShutdownLocalAcpAgentOptions = {
  agentProcess: ChildProcess;
  client?: AgentClient | null;
  acpSessionId?: ACPSessionId | null;
  logger: Logger;
  sessionLabel: string;
  /**
   * The session is one-shot scratch work: remove it from the agent's history with
   * `session/delete` when advertised, else close it as usual.
   */
  deleteSession?: boolean;
  closeSessionTimeoutMs?: number;
  exitTimeoutMs?: number;
  /** Skip graceful wait when the caller already aborted or timed out. */
  force?: boolean;
  /** Test seam for the OS process table. */
  nodeProcess?: NodeProcessApi;
};

export async function shutdownLocalAcpAgent(options: ShutdownLocalAcpAgentOptions): Promise<void> {
  const closeSessionTimeoutMs = Math.max(0, options.closeSessionTimeoutMs ?? 5000);
  const exitTimeoutMs = Math.max(1, options.exitTimeoutMs ?? 3000);

  if (options.client && options.acpSessionId) {
    try {
      const deleted =
        options.deleteSession === true &&
        (await options.client.deleteSession(options.acpSessionId, closeSessionTimeoutMs));
      if (!deleted) await options.client.closeSession(options.acpSessionId, closeSessionTimeoutMs);
    } catch (error) {
      options.logger.debug(
        `[${options.sessionLabel}] ACP session ${options.deleteSession ? 'delete' : 'close'} failed during local agent shutdown: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
  }

  if (typeof options.client?.shutdownRuntime === 'function') {
    try {
      await options.client.shutdownRuntime();
    } catch {
      /** Best-effort runtime scope teardown before process termination. */
    }
  }

  try {
    await terminateAcpProcessTree(options.agentProcess, {
      logger: options.logger,
      sessionLabel: options.sessionLabel,
      exitTimeoutMs,
      force: options.force,
      nodeProcess: options.nodeProcess,
    });
  } catch (error) {
    // These probe, title, and login agents are never reused, so a survivor
    // cannot receive new work; it is a leak to surface, not a caller failure.
    options.logger.warn(
      `[${options.sessionLabel}] ACP agent process could not be terminated: ${formatErrorMessage(error)}`
    );
  }
}
import {
  buildProfileEnvironment,
  prepareProfileSpawn,
  type ManagedProfileExecution,
  type PreparedProfileLaunch,
} from './managed-profile';
