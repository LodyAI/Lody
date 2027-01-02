import { encryptedGithubTokenPort } from './e2ee/runtime-cloud-port';
import { BotTriggerService, dispatchBotTriggersAction } from '@/automations/connectors/service';
import { BotCollabRequestService } from '@/bot/bot-collab-request-service';
import { BotInboxService } from '@/bot/bot-inbox-service';
import { resolveBotGitHubToken } from '@/bot/bot-pr-actions';
import { BotQuestionService } from '@/bot/bot-question-service';
import { SessionUserResolver } from '@/session/session-user-resolver';
import { projectConfigStore } from '../plugins/project-config-store';
import { makePluginApproval } from '../plugins/plugin-control-approval';
import {
  composeMachineHostDispatch,
  type ResolveStandalonePluginOperation,
} from '../plugins/workflow/daemon-command-executor';
import path from 'node:path';
import { getLodyDataDir } from '@lody/shared/node/installation-profile';
import type { LodyPresenceStateMap, ManagedDaemonUpgradeOptions } from '@lody/shared';
import { isCloudE2eeDeviceRevoked, isCloudE2eeMemberRemoved } from './cloud-e2ee-errors';
import { listMergedAgentConfigs } from '@/lib/agent-config-machine-flock';
import { worktreeGitLegacy } from '@/session/worktree/git-execution-legacy';
import type {
  LocalE2eeResetRequest,
  LocalE2eeResetResponse,
  LocalE2eePairingRequestV2,
  LocalE2eePrepareReplyV2,
  LocalE2eeActivateResponse,
} from '@lody/shared/e2ee-local-pairing';
import { workspaceSupports } from '@lody/shared/workspace-streams-content';
import { initCliAnalytics, setCliAnalyticsUserId } from '@/lib/analytics/posthog';
import { ensureImplicitLocalWorkspace } from '@/lib/cli-platform';
import { CliRuntimeStateReporter } from '@/lib/cli-runtime-state';
import { WorkspaceWatchCoordinator } from '@/lib/code-collab/workspace-watch-coordinator';
import { listAliveSessionMetas, sendDesktopSessionControl } from '@/lib/command-runtime';
import type { DaemonWorkspaceAccess } from '@/lib/session-command-environment';
import { TonboHoldManager } from '@/lib/tonbo-hold';
import { retireSorbetAcpService } from '@/lib/sorbet-service-retire';
import { watchTonboResume } from '@/lib/tonbo-resume';
import type { CliE2eeRemoteActivation, CliE2eeWorkspaceLegacy } from '@/lib/e2ee/workspace-legacy';
import {
  startLocalIpcSocketServers,
  stopLocalIpcSocketServers,
} from '@/lib/local-ipc-socket-server';
import {
  startLocalLoroDataPlaneServer,
  stopLocalLoroDataPlaneServer,
} from '@/lib/local-loro-data-plane-server';
import type { LocalProbeConfig } from '@/lib/local-probe';
import {
  LocalProjectControlService,
  LocalProjectCreateDirectoryError,
} from '@/lib/local-project-control-service';
import { LocalProjectHistorySyncService } from '@/lib/local-project-history-sync-service';
import {
  readMachineLocalProjects,
  reconcileMachineLocalProjectRootPaths,
  removeMachineLocalProject,
  resolveWorkspaceLocalProject,
  resolveWorkspaceLocalProjectRootPath,
  resolveWorkspaceLocalProjectRootPathWithRetry,
  resolveWorkspaceLocalProjectWithSyncOnMiss,
  renameMachineLocalProject,
  upsertMachineLocalProject,
  readLocalProjectRootResolveSyncTimeoutMs,
} from '@/lib/local-project-meta';
import { preflightLocalProjectWorktreeRemoval } from '@/lib/local-project-removal';
import type { LocalSessionControlConfig } from '@/lib/local-session-control';
import { startLocalTerminalServer, stopLocalTerminalServer } from '@/lib/local-terminal-server';
import {
  localCatalogWorkspaceToWorkspaceListItem,
  makeLocalWorkspaceCatalog,
  type LocalWorkspaceCatalogService,
  type LocalWorkspaceCatalogSnapshot,
} from '@/lib/local-workspace-catalog';
import { Lody } from '@/lib/lody';
import {
  E2eeBindingUnreadableError,
  E2eeModeConflictError,
  classifyRetainedE2eeMode,
} from '@/lib/e2ee/retained-binding';
import { readTimeoutEnv } from '@/lib/loro/timeout-utils';
import type { MachineProcessLifecycleAction } from '@/lib/machine-lifecycle';
import { loadPrPollerConfig } from '@/lib/pr-poller/pr-poller-config';
import { PrPollerStateStore } from '@/lib/pr-poller/pr-poller-state';
import {
  createLodyPrPollerWorkspace,
  type PrPollerWorkspaceHandle,
} from '@/lib/pr-poller/pr-poller-workspace';
import { disposeDefaultGitHostService } from '@/lib/git-hosts';
import { makePrStatusPoller, type PrStatusPollerShape } from '@/lib/pr-poller/pr-status-poller';
import { RemoteBridge } from '@/lib/remote-bridge';
import { makeTerminalPtyService, type TerminalPtyServiceApi } from '@/lib/terminal-pty-service';
import {
  resolveTerminalWorkdirFromMetadata,
  type TerminalSessionMetaLookup,
} from '@/lib/terminal-workdir-resolver';
import { findWorkspacesBySelector, formatWorkspaceCandidate } from '@/lib/workspace-selector';
import { startLodyMcpHttpServer, stopLodyMcpHttpServer } from '@/mcp/lody-mcp-http-server';
import { MemoryPressureSampler } from '@/monitor/memory-pressure-sampler';
import pkg from '@/pkg';
import {
  deleteLocalProjectWorktreeSetup,
  handleLocalProjectWorktreeConfigRequest,
  isLocalProjectWorktreeConfigRequest,
} from '@/session/worktree/worktree-setup-config-store';
import { formatErrorMessage, formatErrorWithCauses } from '@/utils/format-error';
import { reportIfWasmFault } from '@/lib/loro/wasm-runtime-health';
import {
  authorityStamp,
  authorityTimeLeft,
  withinAuthorityLimit,
  type AuthorityStamp,
} from './e2ee/authority-clock';
import { Logger } from '@/utils/logger';
import { traceAsync } from '@/utils/trace-span';
import type { CloudAccessSnapshot, CloudPort } from '@lody/platform';
import {
  DUPLICATE_MACHINE_ID_ISSUE_CODE,
  type AutoRegisteredBuiltinAgentType,
  MachineId,
  WorkspaceId,
  getServerNow,
  getSessionRoomId,
  isLoroRepoDocDeleted,
  startTimeSyncLegacy,
  type CliRuntimeConnectivity,
  type CliRuntimeWorkspace,
  type LocalProjectControlErrorCode,
  type LocalProjectControlRequest,
  type LocalProjectControlResponse,
  type LocalProjectId,
  type LocalSessionControlRequest,
  type LocalSessionControlResponse,
  type MachineLifecycleCapability,
  type SessionId,
  type SessionMeta,
} from '@lody/shared';
import type { LocalLoroDataPlaneServerLegacy } from '@lody/shared/local-loro-data-plane-server';
import type { PluginRuntime } from '../plugins/plugin-runtime';
import { Effect } from 'effect';
import { ScheduleConfigurationError } from './schedules/schedule-engine';
import {
  createScheduleWorkspace,
  type ScheduleWorkspaceHandle,
} from './schedules/schedule-workspace';
import { workspaceCleanupOwnerLegacy } from './workspace-cleanup-legacy';
import {
  createAutomationWorkspaceLegacy,
  type AutomationWorkspaceHandle,
} from '@/automations/workspace-legacy';
import { closeProcessLocalLoroWriterLegacy } from '@lody/shared/local-loro-writer/legacy';

const FLEET_RUNTIME_STATE_INTERVAL_MS = 2_000;
const FLEET_REMOTE_BRIDGE_OFFLINE_GRACE_MS = 15_000;
/** How long an encrypted runtime stays attached with nothing confirming its access: the
 * longest window of specs/e2ee/execution-freshness-outage.md, so the bridge outlasts every
 * request that window allows. e2ee/execution-authorization.ts decides each request. */
const FLEET_ENCRYPTED_AUTHORITY_LIMIT_MS = 24 * 60 * 60_000;
const isExplicitAccessRefusal = (error: unknown) =>
  isCloudE2eeMemberRemoved(error) ||
  isCloudE2eeDeviceRevoked(error) ||
  /\bunauthori[sz]ed\b/i.test(formatErrorWithCauses(error));
const FLEET_RECONCILE_RETRY_INITIAL_DELAY_MS = 5_000;
const FLEET_RECONCILE_RETRY_MAX_DELAY_MS = 5 * 60_000;
const FLEET_WORKSPACE_START_CONCURRENCY = 4;

export function syncCliServerTime(logger: Logger, serverUrl: string) {
  return startTimeSyncLegacy(`${serverUrl}/api/time`, () => {
    logger.debug('Time synchronization unavailable; retaining the previous calibration.');
  });
}

type WorkspaceListItem = {
  id: string;
  name: string;
  slug: string | null;
  role: string;
  contentMode?: string;
  genesisHash?: string;
};

type AuthorizedWorkspaceList = Extract<CloudAccessSnapshot, { status: 'authorized' }>;

type WorkspaceRuntimeState = {
  workspace: WorkspaceListItem;
  lody: Lody;
  prPollerWorkspace: PrPollerWorkspaceHandle | null;
  schedules: ScheduleWorkspaceHandle;
  automations?: AutomationWorkspaceHandle;
  botTriggers?: BotTriggerService;
  botCollabRequests?: BotCollabRequestService;
  botInbox?: BotInboxService;
  botQuestion?: BotQuestionService;
  automationsStart?: Promise<AutomationWorkspaceHandle>;
  automationsRetryAt?: number;
  localProjectReconciliation?: { stop: AbortController; done: Promise<void> };
  cleanupOwner?: ReturnType<typeof workspaceCleanupOwnerLegacy>;
  cleanupReceipt?: Promise<void>;
  cleanupFailure?: unknown;
  cleanupCauses?: unknown[];
};

/** Mode is immutable: a running encrypted runtime keeps its verified mode and
 * genesis when a listing names another one. */
function keepsEncryptedMode(
  running: { contentMode?: string; genesisHash?: string },
  listed: { contentMode?: string; genesisHash?: string }
): boolean {
  return (
    running.contentMode === 'e2ee' &&
    (listed.contentMode !== 'e2ee' || listed.genesisHash !== running.genesisHash)
  );
}

const FLEET_WORKSPACE_RETRY_INITIAL_DELAY_MS = 5_000;
const FLEET_WORKSPACE_RETRY_MAX_DELAY_MS = 5 * 60_000;

function isPermanentLocalStoreError(error: unknown, seen = new Set<unknown>()): boolean {
  if (!error || typeof error !== 'object' || seen.has(error)) return false;
  seen.add(error);
  const candidate = error as {
    readonly _tag?: unknown;
    readonly reason?: unknown;
    readonly cause?: unknown;
  };
  if (candidate._tag === 'LocalStoreError') {
    return candidate.reason === 'corrupt' || candidate.reason === 'incompatible';
  }
  if (candidate.cause !== undefined) {
    return isPermanentLocalStoreError(candidate.cause, seen);
  }
  return false;
}

export class LodyFleet {
  private readonly resolveStandalonePluginOperation?: ResolveStandalonePluginOperation;
  private pluginWorkspaceId?: string;
  private plugins?: PluginRuntime;
  private readonly logger: Logger;
  private readonly builtinAgentConfigCliTypes: AutoRegisteredBuiltinAgentType[];
  private readonly supportRegistryAgentTypes: string[];
  private readonly cliToken: string;
  private readonly userId: string;
  private readonly machineId: MachineId;
  private readonly machineName: string;
  private readonly localProjectControlService: LocalProjectControlService;
  private readonly localWorkspaceCatalog: LocalWorkspaceCatalogService;
  private readonly remoteBridge: RemoteBridge | null;
  private readonly cloudPort: CloudPort;
  private readonly runtimeStateReporter: CliRuntimeStateReporter;
  private readonly terminalPtyService: TerminalPtyServiceApi;
  private readonly memoryPressure: MemoryPressureSampler;
  private readonly onFatalAuthFailure?: (error: Error) => void;
  private readonly localPlatform: boolean;
  private readonly localFirstBootstrap: boolean;
  private readonly pendingRemoteActivation: CliE2eeRemoteActivation | undefined;
  private remoteActivationAbort: AbortController | undefined;
  private remoteActivationCompletion: Promise<void> | undefined;
  private readonly onProcessLifecycleAction?: (action: MachineProcessLifecycleAction) => void;
  private readonly startupTimeSync?: Promise<void>;
  private readonly machineLifecycleCapability: MachineLifecycleCapability;
  private readonly prepareManagedUpgrade?: (
    requestId: string,
    target: string,
    upgrade?: ManagedDaemonUpgradeOptions
  ) => Promise<string>;
  private readonly prStatusPoller: PrStatusPollerShape;
  private readonly workspaceWatchCoordinator: WorkspaceWatchCoordinator;
  private readonly tonboHold: TonboHoldManager;

  private readonly runtimes = new Map<string, WorkspaceRuntimeState>();
  private readonly startInFlight = new Map<string, Promise<void>>();
  private readonly e2eeActivationInFlight = new Map<
    string,
    { intent: string; completion: Promise<void> }
  >();
  private readonly retryTimers = new Map<string, NodeJS.Timeout>();
  private readonly desiredWorkspaces = new Map<string, WorkspaceListItem>();
  private readonly e2eeResets = new Map<string, Promise<LocalE2eeResetResponse>>();
  private readonly waitingForPairing = new Set<string>();
  private readonly remoteRevokedWorkspaceIds = new Set<string>();
  // The local catalog only knows workspaces an earlier run reconciled. Pairing a
  // workspace it lacks waits for the first authoritative list outcome, never longer.
  private settleFirstRemoteWorkspaceList: () => void = () => {};
  private readonly firstRemoteWorkspaceListSettled = new Promise<void>((resolve) => {
    this.settleFirstRemoteWorkspaceList = resolve;
  });

  private unsubscribeWorkspaces: (() => void) | null = null;
  private stopped = false;
  private shutdownReceipt: Promise<void> | undefined;
  private identityRestorePending = false;
  private shutdownRecovery: Promise<void> | undefined;
  private localServiceReleaseFailure: unknown;
  private globalShutdownReceipt: Promise<void> | undefined;
  private readonly cleanupOwners = new Map<string, WorkspaceRuntimeState>();
  private readonly startupCleanupOwners = new Map<
    string,
    { run(): Promise<void>; retry(): Promise<void> }
  >();
  private runtimeStateTimer: NodeJS.Timeout | null = null;
  private hasWorkspaceRetryIssue = false;
  private hasControlOfflineIssue = false;
  private hasControlReconnectingIssue = false;
  private lastConnectivity: CliRuntimeConnectivity | null = null;
  private static readonly REJECTED_MACHINE_ACCESS_TIMEOUT_MS = 15_000;
  private invalidTokenReported = false;
  private stopTonboResumeWatch?: () => void;
  private pairedMachineRemoval?: Promise<void>;
  private rejectedMachineAccessSettlement?: Promise<void>;
  private rejectedMachineAccessAbort?: AbortController;
  private lastCachedWorkspaceSignature: string | null = null;
  private remoteBridgeOfflineTimer: NodeJS.Timeout | null = null;
  private remoteBridgeOfflineRefused = false;
  /** Set once the list outage's grace window ends, cleared when the list answers. */
  private remoteBridgeOutage = false;
  private authorityClock = authorityStamp;
  private workspaceListConfirmedAt: AuthorityStamp | null = null;
  private readonly encryptedAuthorityConfirmedAt = new Map<string, AuthorityStamp>();
  private readonly suspendedEncryptedWorkspaces = new Set<string>();
  private encryptedAuthorityTimer: NodeJS.Timeout | null = null;
  // Last valid workspace list, retried after an apply/reconcile failure. The
  // Convex subscription only re-fires on actual list changes, so without this a
  // one-off reconcile failure (e.g. a catalog write error) could leave the fleet
  // permanently un-reconciled / un-attached.
  private lastValidWorkspaceListResult: AuthorizedWorkspaceList | null = null;
  private modeConflictWorkspaceIds = new Set<string>();
  // Unreadable pairing bindings, by errno: one Fleet-level issue per errno, a
  // backoff per workspace, and a full stack only for an errno's first occurrence.
  private readonly unreadableBindings = new Map<string, Set<string>>();
  private readonly unreadableBindingDelayMs = new Map<string, number>();
  private readonly unreadableBindingStacksLogged = new Set<string>();
  private readonly startRetryDelayMs = new Map<string, number>();
  private readonly failedStartWorkspaceIds = new Set<string>();
  private readonly quarantinedWorkspaceIds = new Set<string>();
  private reconcileRetryTimer: NodeJS.Timeout | null = null;
  private reconcileRetryDelayMs = 0;

  constructor(options: {
    resolveStandalonePluginOperation?: ResolveStandalonePluginOperation;
    logger: Logger;
    builtinAgentConfigCliTypes: AutoRegisteredBuiltinAgentType[];
    supportRegistryAgentTypes?: string[];
    cliToken: string;
    userId: string;
    machineId: MachineId;
    machineName: string;
    runtimeStateReporter: CliRuntimeStateReporter;
    localWorkspaceCatalog?: LocalWorkspaceCatalogService;
    cloudPort: CloudPort;
    localFirstBootstrap?: boolean;
    pendingRemoteActivation?: CliE2eeRemoteActivation;
    startupTimeSync?: Promise<void>;
    machineLifecycleCapability: MachineLifecycleCapability;
    prepareManagedUpgrade?: (
      requestId: string,
      target: string,
      upgrade?: ManagedDaemonUpgradeOptions
    ) => Promise<string>;
    onFatalAuthFailure?: (error: Error) => void;
    onProcessLifecycleAction?: (action: MachineProcessLifecycleAction) => void;
    tonboHold?: TonboHoldManager;
  }) {
    this.resolveStandalonePluginOperation = options.resolveStandalonePluginOperation;
    this.logger = options.logger;
    this.builtinAgentConfigCliTypes = options.builtinAgentConfigCliTypes;
    this.supportRegistryAgentTypes = options.supportRegistryAgentTypes ?? [];
    this.cliToken = options.cliToken;
    this.userId = options.userId;
    this.machineId = options.machineId;
    this.machineName = options.machineName;
    this.cloudPort = options.cloudPort;
    if (this.cloudPort.identity.userId !== this.userId) {
      throw new Error(
        `CloudPort identity ${this.cloudPort.identity.userId} does not match Fleet identity ${this.userId}`
      );
    }
    this.runtimeStateReporter = options.runtimeStateReporter;
    this.machineLifecycleCapability = options.machineLifecycleCapability;
    this.prepareManagedUpgrade = options.prepareManagedUpgrade;
    this.onFatalAuthFailure = options.onFatalAuthFailure;
    this.localWorkspaceCatalog = options.localWorkspaceCatalog ?? makeLocalWorkspaceCatalog();
    this.memoryPressure = new MemoryPressureSampler(this.logger);
    this.remoteBridge =
      this.cloudPort.streamsTokens || this.cloudPort.e2eeMachineScope
        ? new RemoteBridge({
            logger: this.logger,
            catalog: this.localWorkspaceCatalog,
            e2eeMachineScope: this.cloudPort.e2eeMachineScope,
            userId: this.userId,
            machineId: this.machineId,
            machineName: this.machineName,
            getRuntime: (workspaceId) => this.runtimes.get(workspaceId)?.lody,
          })
        : null;
    this.localPlatform = this.cloudPort.kind === 'local';
    // The local platform has no cloud reconcile: the catalog bootstrap is the
    // only workspace source, so it is unconditionally on.
    this.pendingRemoteActivation = options.pendingRemoteActivation;
    this.localFirstBootstrap =
      this.localPlatform ||
      (options.localFirstBootstrap ?? process.env.LODY_LOCAL_FIRST_BOOTSTRAP !== '0');
    this.startupTimeSync = options.startupTimeSync;
    this.onProcessLifecycleAction = options.onProcessLifecycleAction;
    this.localProjectControlService = new LocalProjectControlService(this.logger);
    this.terminalPtyService = makeTerminalPtyService({
      logger: this.logger,
      resolveSessionWorkdir: async (sessionId) =>
        await this.resolveTerminalSessionWorkdir(sessionId),
    });
    this.prStatusPoller = makePrStatusPoller({
      config: loadPrPollerConfig(),
      stateStore: new PrPollerStateStore({ logger: this.logger }),
      logger: this.logger,
    });
    this.workspaceWatchCoordinator = new WorkspaceWatchCoordinator(this.logger);
    this.tonboHold = options.tonboHold ?? new TonboHoldManager({ logger: this.logger });
  }

  async start(): Promise<void> {
    this.tonboHold.markActivity('daemon-start');
    if (process.platform === 'linux' && process.env.LODY_MACHINE_HOST_TYPE === 'cloud') {
      this.stopTonboResumeWatch ??= watchTonboResume(getLodyDataDir(), () => {
        if (this.stopped || this.invalidTokenReported) return;
        for (const { lody } of this.runtimes.values()) {
          lody.documentManager.resumeTonboStreams();
        }
      });
    }
    if (this.cloudPort.usage) {
      // Start the analytics poster before any events fire (idempotent; no-op
      // without a key). Local platform: telemetry is off by contract (D-O12).
      setCliAnalyticsUserId(this.userId);
      initCliAnalytics();
    }
    this.memoryPressure.start();
    if (this.pendingRemoteActivation) this.finishRemoteActivation(this.pendingRemoteActivation);

    const localProbeConfig: LocalProbeConfig = {
      machineId: this.machineId,
      cliVersion: pkg.version,
      logger: this.logger,
      getRuntimeState: () => this.runtimeStateReporter.snapshot(),
    };

    this.runtimeStateReporter.setStartupStage('fleet-start');
    const localControlConfig: LocalSessionControlConfig = {
      approvePluginAction: makePluginApproval(),
      dispatchPlugin: async ({ command, encryptedWorkspaceId }) => {
        if (encryptedWorkspaceId !== undefined) {
          const runtime = this.runtimes.get(encryptedWorkspaceId);
          if (!runtime) throw Error('Encrypted workspace not running');
          return runtime.lody.dispatchEncryptedPluginControl(command);
        }
        if (!this.plugins) throw new Error('Plugin host unavailable');
        const { Registry } = await import('../plugins/workflow/plugin-registry');
        if (!this.plugins || this.stopped) throw new Error('Plugin host unavailable');
        return this.plugins.runPromise(Effect.flatMap(Registry, (r) => r.dispatch(command)));
      },
      machineId: this.machineId,
      logger: this.logger,
      dispatchSession: async (message, options) =>
        await this.dispatchLocalSessionControl(message, options),
      dispatchProject: async (message) => await this.dispatchLocalProjectControl(message),
      dispatchAutomation: async (message) => {
        const runtime = await this.resolveWorkspaceRuntime(message.workspaceId as WorkspaceId);
        try {
          return {
            ok: true,
            result: await (
              await this.ensureAutomations(runtime)
            ).command(message.command, message.requesterSessionId, message.source),
          };
        } catch (cause) {
          return {
            ok: false,
            error: cause instanceof Error ? cause.message : 'Automation command failed',
          };
        }
      },
      dispatchSessionInboxDeliver: async (message) => {
        const { deliverSessionInboxMessage } = await import('./session-inbox-deliver');
        return await deliverSessionInboxMessage(message, {
          machineId: this.machineId,
          ownerUserId: this.userId,
          getWorkspaces: () =>
            Array.from(this.runtimes.values(), (runtime) => ({
              workspaceId: runtime.workspace.id,
              manager: runtime.lody.documentManager,
              revoked: this.remoteRevokedWorkspaceIds.has(runtime.workspace.id),
              canEdit: (sessionId, userId) =>
                runtime.lody.getAutomationSessionAuthority().canEdit(sessionId, userId),
            })),
          isStartupSyncPending: () =>
            this.runtimeStateReporter.snapshot().startupStage !== 'ready' ||
            this.startInFlight.size > 0 ||
            this.waitingForPairing.size > 0,
        });
      },
      dispatchE2eeReset: (message) => this.resetLocalE2eeIdentity(message),
      dispatchE2eePairing: (message) => this.dispatchLocalE2eePairing(message),
      dispatchSchedule: async (message) => {
        const runtime = await this.resolveWorkspaceRuntime(message.workspaceId as WorkspaceId);
        const { executeScheduleCommand } = await import('./schedules/schedule-command-service');
        try {
          const result = await executeScheduleCommand(
            {
              manager: runtime.lody.documentManager,
              workspace: runtime.workspace,
              auth: {
                token: this.cliToken,
                userId: this.userId,
                userName: '',
                userEmail: '',
                machineId: this.machineId,
                machineName: this.machineName,
              },
              localOnly: this.localPlatform,
              requesterSessionId: message.requesterSessionId as SessionId | undefined,
              authorizeMember: async ({ ownerId, machineId, localProjectId }) => {
                const verdict = await this.cloudPort.access.verifyMachineAccess({
                  workspaceId: runtime.workspace.id as WorkspaceId,
                  machineId: (machineId ?? this.machineId) as MachineId,
                  requesterUserId: ownerId,
                  ...(localProjectId ? { localProjectId } : {}),
                });
                return verdict.allowed;
              },
            },
            message.command
          );
          return { ok: true, result };
        } catch (error) {
          return {
            ok: false,
            error: error instanceof Error ? error.message : 'Schedule command failed',
          };
        }
      },
      dispatchMachineRpc: async (message, signal) =>
        await this.dispatchLocalMachineRpc(message, signal),
      dispatchMachineRpcProxy: async (message, signal) =>
        await this.dispatchLocalMachineRpcProxy(message, signal),
      dispatchWorkspaceBundle: async (message) => {
        const runtime = await this.resolveWorkspaceRuntime(message.workspaceId as WorkspaceId);
        const { handleWorkspaceBundleControl } = await import('./workspace-bundle/control');
        const { daemonBundleWorkspace } = await import('./workspace-bundle/daemon');
        return await handleWorkspaceBundleControl(message, {
          workspace: daemonBundleWorkspace(runtime.workspace.id, runtime.lody.documentManager, {
            sync: !this.localPlatform,
          }),
          role: runtime.workspace.role,
          actor: { userId: this.userId, machineId: this.machineId, lodyVersion: pkg.version },
          journalDir: path.join(getLodyDataDir(), 'workspace-imports'),
        });
      },
    };
    await traceAsync(this.logger, 'startup.local_ipc', undefined, async () => {
      await startLocalIpcSocketServers({
        probe: localProbeConfig,
        control: localControlConfig,
        version: pkg.version,
      });
    });
    await Promise.all([
      traceAsync(this.logger, 'startup.local_terminal', undefined, async () => {
        await startLocalTerminalServer({
          logger: this.logger,
          terminalPtyService: this.terminalPtyService,
        });
      }),
      traceAsync(this.logger, 'startup.local_data_plane', undefined, async () => {
        await startLocalLoroDataPlaneServer({
          logger: this.logger,
          getWorkspaceServer: (workspaceId) => this.getWorkspaceLoroDataPlaneServer(workspaceId),
        });
      }),
      traceAsync(this.logger, 'startup.mcp_http', undefined, async () => {
        // Never fatal: on failure agents keep the per-session stdio MCP entry.
        await startLodyMcpHttpServer({ logger: this.logger });
      }),
    ]);

    // Await the first server-time calibration after local sockets are bound so
    // Electron/CLI probes and the local Loro data plane can connect immediately,
    // while still calibrating before time-sensitive heartbeats and unread detection.
    if (this.startupTimeSync) {
      this.runtimeStateReporter.setStartupStage('sync-time');
      await this.startupTimeSync;
    }

    // Start the PR poller BEFORE any workspace runtime can connect: the
    // local-first catalog bootstrap below registers each workspace with the
    // poller as it connects, and registration on a not-yet-started poller is
    // dropped (regression: a freshly restarted daemon polled nothing because
    // all local-catalog workspaces registered before the poller started).
    // Repository reads use local credentials even without hosted integration.
    Effect.runSync(this.prStatusPoller.start);

    if (this.localPlatform) {
      // D-O14: the single implicit workspace is provisioned before bootstrap
      // so a first run and a restart take the same path.
      await traceAsync(this.logger, 'startup.local_workspace_provision', undefined, async () => {
        const workspace = await ensureImplicitLocalWorkspace({
          catalog: this.localWorkspaceCatalog,
          identity: { userId: this.userId, createdAt: new Date(getServerNow()).toISOString() },
          machineId: this.machineId,
          machineName: this.machineName,
          logger: this.logger,
        });
        if (workspace.role === 'owner' && process.env.LODY_PLUGIN_SAFE_MODE !== '1') {
          const plugin = await import('../plugins/plugin-runtime').catch(() => {
            this.logger.warn('Plugin runtime unavailable');
            return undefined;
          });
          if (!plugin || this.stopped) return;
          const { makePluginRuntime, Registry } = plugin;
          const daemon = makePluginRuntime(
            path.join(getLodyDataDir(), 'plugins', encodeURIComponent(workspace.id)),
            workspace.id,
            this.machineId,
            (m) => this.logger.warn(m),
            undefined,
            composeMachineHostDispatch(this.resolveStandalonePluginOperation),
            async (frame) =>
              (await this.runtimes.get(workspace.id)?.lody.admitPluginEvent(frame)) ?? false,
            projectConfigStore(
              () => this.runtimes.get(workspace.id)?.lody.documentManager,
              workspace.id as WorkspaceId,
              this.machineId
            )
          );
          this.pluginWorkspaceId = workspace.id;
          this.plugins = daemon;
          void daemon.runPromise(Effect.flatMap(Registry, (r) => r.start)).catch(async () => {
            if (this.plugins === daemon) this.plugins = undefined;
            this.logger.warn('Plugin catalog unavailable');
            await daemon.dispose().catch(() => this.logger.warn('Plugin cleanup failed'));
          });
        }
      });
    }

    if (this.localFirstBootstrap) {
      await traceAsync(this.logger, 'startup.local_catalog_bootstrap', undefined, async () => {
        await this.bootstrapFromLocalCatalog();
      });
      this.runtimeStateReporter.setStartupStage('ready');
      this.refreshRuntimeState();
      this.startRuntimeStateLoop();
    }

    if (this.localPlatform) {
      // Zero cloud I/O: no Convex client, no workspace subscription, no remote
      // bridge attach. The catalog bootstrap above is the entire workspace
      // lifecycle.
      return;
    }

    await traceAsync(
      this.logger,
      'startup.workspace_subscription',
      { waitForInitial: !this.localFirstBootstrap },
      async () =>
        await this.startWorkspaceSubscription({ waitForInitial: !this.localFirstBootstrap })
    );
  }

  /**
   * Presence snapshots of every hosted workspace, read on demand when a turn
   * finishes. A workspace whose presence cannot be read is skipped, never fatal.
   */
  private readHostedPresenceStates(): LodyPresenceStateMap[] {
    const snapshots: LodyPresenceStateMap[] = [];
    for (const { lody } of this.runtimes.values()) {
      try {
        const states = lody.documentManager.getPresenceStates();
        if (states) snapshots.push(states);
      } catch (error) {
        reportIfWasmFault(error);
      }
    }
    return snapshots;
  }

  private async bootstrapFromLocalCatalog(): Promise<void> {
    let snapshot: LocalWorkspaceCatalogSnapshot;
    try {
      snapshot = await Effect.runPromise(this.localWorkspaceCatalog.read());
    } catch (error) {
      if (this.localPlatform) {
        throw new Error(
          `[fleet] Local workspace catalog is unavailable: ${formatErrorMessage(error)}`,
          { cause: error }
        );
      }
      // Missing/corrupt catalogs already self-recover inside read(); anything
      // that still fails here (e.g. a permission error in the installation data root) must not
      // take the daemon down — skip the local-first bootstrap and let the
      // Convex subscription drive the workspace list instead.
      this.logger.warn(
        `[fleet] Skipping local catalog bootstrap (catalog unreadable): ${formatErrorMessage(error)}`
      );
      return;
    }

    // The catalog was written under the identity of the last reconciled login.
    // After an account switch none of it may be booted for the current user:
    // starting another account's cached workspaces would serve their local data
    // plane and leave ghost runtimes running (the remote reconcile only marks
    // them remote_missing; it does not stop retained runtimes).
    if (snapshot.identity?.userId !== this.userId) {
      this.logger.debug(
        '[fleet] Local workspace catalog identity does not match the current user; skipping local-first bootstrap'
      );
      return;
    }

    if (snapshot.encryptedCatalogError || snapshot.encryptedCatalogUnavailable) {
      this.logger.warn(
        '[fleet] Encrypted workspace catalog unavailable; ordinary cached workspaces remain usable.'
      );
      this.runtimeStateReporter.upsertIssue({
        code: 'encrypted_workspace_catalog_unavailable',
        severity: 'warning',
        recoverable: true,
        message:
          'Encrypted workspace cache is unavailable. Its files have been preserved; retry after local storage recovers.',
      });
    } else {
      this.runtimeStateReporter.clearIssue('encrypted_workspace_catalog_unavailable');
    }

    const workspaces = snapshot.workspaces.filter((workspace) => workspace.state === 'active');
    if (workspaces.length === 0) {
      this.logger.debug('[fleet] Local workspace catalog is empty');
      return;
    }

    this.logger.debug(`[fleet] Bootstrapping ${workspaces.length} workspace(s) from local catalog`);
    const cached = workspaces.map(localCatalogWorkspaceToWorkspaceListItem);
    const conflicts = this.screenRetainedModes(cached);
    await this.applyWorkspaceList(cached.filter((workspace) => !conflicts.has(workspace.id)));
  }

  private async startWorkspaceSubscription(options: { waitForInitial: boolean }): Promise<void> {
    // Subscribe to the user's workspace list. Remote is the reconcile source once reachable;
    // local catalog remains the bootstrap source so startup does not wait on Convex.
    const confirmationStartedAt = Date.now();
    const initial = new Promise<void>((resolve, reject) => {
      let initialResolved = false;

      const rejectRemoteAuthentication = (message: string) => {
        if (this.invalidTokenReported) return;
        this.invalidTokenReported = true;
        this.logger.error(message);
        this.runtimeStateReporter.setBackendAuthorization('rejected');
        this.runtimeStateReporter.setBackendConnection('disconnected');
        this.runtimeStateReporter.upsertIssue({
          code: 'auth_token_invalid',
          severity: 'fatal',
          recoverable: false,
          message,
        });
        void this.handleRemoteBridgeOffline();
        this.settleFirstRemoteWorkspaceList();
        const error = new Error(message);
        const duringStartup = !initialResolved;
        initialResolved = true;
        const finish = () => {
          if (duringStartup && options.waitForInitial) {
            reject(error);
          } else {
            if (!this.stopped) this.onFatalAuthFailure?.(error);
            if (duringStartup) resolve();
          }
        };
        if (this.cloudPort.e2eeMachineScope) {
          void this.settleRejectedMachineAccess()
            .catch((cause: unknown) =>
              this.logger.warn(
                `[fleet] Machine access cleanup failed: ${formatErrorMessage(cause)}`
              )
            )
            .finally(finish);
        } else {
          finish();
        }
      };

      const unsubscribe = this.cloudPort.access.watchWorkspaceAccess(
        (result) => {
          if (this.invalidTokenReported) return;
          if (result.status === 'unauthorized') {
            rejectRemoteAuthentication(result.reason);
            return;
          }
          if (result.userId !== this.userId) {
            rejectRemoteAuthentication(
              `Remote CLI identity ${result.userId} does not match cached identity ${this.userId}.`
            );
            return;
          }

          this.runtimeStateReporter.setBackendAuthorization('authorized');
          this.runtimeStateReporter.setBackendConnection('connected');

          if (!initialResolved) {
            this.logger.debug(
              `[startup] Remote authentication confirmed durationMs=${
                Date.now() - confirmationStartedAt
              }`
            );
          }
          this.runtimeStateReporter.clearIssue('workspace_subscription_error');
          this.lastValidWorkspaceListResult = result;
          this.workspaceListConfirmedAt = this.authorityClock();
          this.endRemoteBridgeOutage();
          const applyPromise = this.applyRemoteWorkspaceList(result);
          void applyPromise.then(
            this.settleFirstRemoteWorkspaceList,
            this.settleFirstRemoteWorkspaceList
          );

          if (!initialResolved) {
            initialResolved = true;
            void applyPromise
              .then(() => {
                this.runtimeStateReporter.setStartupStage('ready');
                this.refreshRuntimeState();
                this.startRuntimeStateLoop();
                resolve();
              })
              .catch(reject);
          } else {
            void applyPromise.catch((error: unknown) => {
              const message = `[fleet] Failed to apply workspace list: ${formatErrorMessage(
                error
              )}`;
              this.logger.warn(message);
              this.runtimeStateReporter.upsertIssue({
                code: 'workspace_list_apply_failed',
                severity: 'warning',
                recoverable: true,
                message,
              });
              this.scheduleReconcileRetry();
            });
          }
        },
        (error) => {
          const message = `[fleet] Workspace subscription error: ${formatErrorMessage(error)}`;
          this.logger.warn(message);
          this.runtimeStateReporter.setBackendConnection('disconnected');
          this.runtimeStateReporter.upsertIssue({
            code: 'workspace_subscription_error',
            severity: 'error',
            recoverable: true,
            message,
          });
          this.refreshRuntimeState();
          // Transient subscription errors get a grace window before the data
          // plane detaches; a recovered workspace list cancels the timer.
          this.scheduleRemoteBridgeOffline(isExplicitAccessRefusal(error));
          this.settleFirstRemoteWorkspaceList();

          if (!initialResolved) {
            initialResolved = true;
            if (options.waitForInitial) {
              if (typeof unsubscribe === 'function') {
                unsubscribe();
              }
              this.unsubscribeWorkspaces = null;
              reject(new Error(message));
            } else {
              resolve();
            }
          }
        }
      );

      this.unsubscribeWorkspaces = unsubscribe;
    });

    if (options.waitForInitial) {
      await initial;
      return;
    }

    void initial.catch((error: unknown) => {
      this.logger.warn(`[fleet] Workspace subscription failed: ${formatErrorMessage(error)}`);
    });
  }

  private awaitRejectedAccessBounded(
    work: Promise<unknown>,
    timeoutMs: number,
    signal: AbortSignal
  ): Promise<void> {
    if (signal.aborted) {
      void work.catch(() => undefined);
      return Promise.resolve();
    }
    if (timeoutMs <= 0) {
      void work.catch(() => undefined);
      return Promise.reject(new Error('Timed out settling rejected machine access'));
    }
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        fn();
      };
      const onAbort = () => done(resolve);
      const timer = setTimeout(() => {
        done(() => reject(new Error('Timed out settling rejected machine access')));
      }, timeoutMs);
      timer.unref?.();
      signal.addEventListener('abort', onAbort, { once: true });
      void work.then(
        () => done(resolve),
        (cause: unknown) => done(() => reject(cause))
      );
    });
  }

  private settleRejectedMachineAccess(): Promise<void> {
    if (this.rejectedMachineAccessSettlement) return this.rejectedMachineAccessSettlement;
    const abort = new AbortController();
    this.rejectedMachineAccessAbort = abort;
    if (this.stopped) abort.abort();
    const settlement = this.runSettleRejectedMachineAccess(abort.signal).finally(() => {
      if (this.rejectedMachineAccessAbort === abort) this.rejectedMachineAccessAbort = undefined;
      if (this.rejectedMachineAccessSettlement === settlement) {
        this.rejectedMachineAccessSettlement = undefined;
      }
    });
    this.rejectedMachineAccessSettlement = settlement;
    return settlement;
  }

  private async runSettleRejectedMachineAccess(signal: AbortSignal): Promise<void> {
    const scope = this.cloudPort.e2eeMachineScope;
    const cloud = this.cloudPort.e2ee;
    if (!scope || !cloud || this.stopped || signal.aborted) return;
    this.parkForPairing(scope.workspaceId);
    const deadline = Date.now() + LodyFleet.REJECTED_MACHINE_ACCESS_TIMEOUT_MS;
    const remainingMs = () => Math.max(0, deadline - Date.now());
    const waitBounded = (work: Promise<unknown>): Promise<void> =>
      this.awaitRejectedAccessBounded(work, remainingMs(), signal);

    if (this.pairedMachineRemoval) {
      await waitBounded(this.pairedMachineRemoval);
      return;
    }
    const running = this.runtimes.get(scope.workspaceId);
    if (running) {
      await waitBounded(running.lody.settleRejectedMachineAccess());
      return;
    }
    const inFlight = this.startInFlight.get(scope.workspaceId);
    if (inFlight) {
      await waitBounded(inFlight.catch(() => undefined));
    }
    if (this.stopped || signal.aborted) return;
    if (this.pairedMachineRemoval) {
      await waitBounded(this.pairedMachineRemoval);
      return;
    }
    const started = this.runtimes.get(scope.workspaceId);
    if (started) {
      await waitBounded(started.lody.settleRejectedMachineAccess());
      return;
    }
    if (
      this.startupCleanupOwners.has(scope.workspaceId) ||
      this.cleanupOwners.has(scope.workspaceId)
    ) {
      await waitBounded(this.retryWorkspaceCleanup(scope.workspaceId));
      if (
        this.stopped ||
        signal.aborted ||
        this.startupCleanupOwners.has(scope.workspaceId) ||
        this.cleanupOwners.has(scope.workspaceId)
      ) {
        return;
      }
    }
    const { openCliE2eeWorkspaceLegacy } = await import('@/lib/e2ee/workspace-legacy');
    if (this.stopped || signal.aborted) return;
    const coldAbort = new AbortController();
    const onShutdownAbort = () => coldAbort.abort();
    if (signal.aborted) coldAbort.abort();
    else signal.addEventListener('abort', onShutdownAbort, { once: true });
    const coldTimer = setTimeout(() => coldAbort.abort(), remainingMs());
    coldTimer.unref?.();
    try {
      const openPromise = openCliE2eeWorkspaceLegacy({
        ...scope,
        machineId: this.machineId,
        accountId: this.userId,
        cloud,
        onUnavailable: () => {},
        signal: coldAbort.signal,
      });
      let workspace: Awaited<ReturnType<typeof openCliE2eeWorkspaceLegacy>> | undefined;
      const cancelPendingOpen = () => {
        coldAbort.abort();
        void openPromise.then(
          (opened) => opened.close().catch(() => undefined),
          () => undefined
        );
      };
      try {
        await waitBounded(
          openPromise.then((opened) => {
            workspace = opened;
          })
        );
      } catch (cause) {
        cancelPendingOpen();
        throw cause;
      }
      if (!workspace) {
        cancelPendingOpen();
        return;
      }
      if (this.stopped || signal.aborted) {
        coldAbort.abort();
        await workspace.close();
        return;
      }
      try {
        await waitBounded(workspace.settleRejectedMachineAccess());
      } finally {
        coldAbort.abort();
        await workspace.close();
      }
    } finally {
      clearTimeout(coldTimer);
      signal.removeEventListener('abort', onShutdownAbort);
    }
  }

  async prepareForShutdown(): Promise<void> {
    const releases = [...this.runtimes.values()].map(({ lody }) => lody.prepareForShutdown());
    await Promise.allSettled(releases);
  }

  shutdown(): Promise<void> {
    return (this.shutdownReceipt ??= this.shutdownOnce());
  }

  recoverShutdown(): Promise<void> {
    if (!this.shutdownReceipt) return this.shutdown();
    if (this.shutdownRecovery) return this.shutdownRecovery;
    const original = this.shutdownReceipt;
    const attempt = (async () => {
      try {
        await original;
        return;
      } catch {
        /* retained workspace owners below */
      }
      for (const id of [...this.cleanupOwners.keys(), ...this.startupCleanupOwners.keys()])
        await this.retryWorkspaceCleanup(id);
      // Workspace recovery cannot prove release of a failed global service owner.
      if (this.localServiceReleaseFailure) throw this.localServiceReleaseFailure;
      // A failed close retains the same writer owner; a released one is a no-op.
      await closeProcessLocalLoroWriterLegacy();
      await this.finishGlobalShutdown();
    })();
    this.shutdownRecovery = attempt;
    void attempt.catch(() => {
      if (this.shutdownRecovery === attempt) this.shutdownRecovery = undefined;
    });
    return attempt;
  }

  private async shutdownOnce(): Promise<void> {
    this.stopped = true;
    this.stopTonboResumeWatch?.();
    this.rejectedMachineAccessAbort?.abort();
    this.remoteActivationAbort?.abort();
    this.settleFirstRemoteWorkspaceList();
    this.stopRuntimeStateLoop();
    this.memoryPressure.stop();
    Effect.runSync(this.prStatusPoller.stop);

    // Stop accepting local work before draining workspace runtimes. Endpoint
    // teardown must not sit behind slow agent/session cleanup, and the owning
    // Host lease remains held until this shutdown barrier completes.
    const localServicesStopped = Promise.allSettled([
      stopLocalIpcSocketServers(),
      this.plugins?.dispose(),
      stopLocalTerminalServer(),
      stopLocalLoroDataPlaneServer(),
      stopLodyMcpHttpServer(),
    ]);

    for (const timer of this.retryTimers.values()) {
      clearTimeout(timer);
    }
    this.retryTimers.clear();
    this.cancelScheduledRemoteBridgeOffline();
    this.endRemoteBridgeOutage();
    this.clearReconcileRetry();
    this.remoteBridge?.shutdown();

    this.unsubscribeWorkspaces?.();
    this.unsubscribeWorkspaces = null;

    const failures: unknown[] = [];
    for (const runtime of this.runtimes.values()) {
      try {
        await this.cleanupWorkspaceRuntime(runtime);
      } catch (cause) {
        failures.push(cause);
      }
    }
    for (const owner of this.startupCleanupOwners.values()) {
      try {
        await owner.run();
      } catch (cause) {
        failures.push(cause);
      }
    }
    const localFailures = (await localServicesStopped).flatMap((result) =>
      result.status === 'rejected' ? [result.reason] : []
    );
    if (localFailures.length) {
      this.localServiceReleaseFailure = new AggregateError(
        localFailures,
        'Local service release remains unproven'
      );
      failures.push(this.localServiceReleaseFailure);
    }
    // Retained workspace and connection owners still release through this writer.
    if (!failures.length) {
      try {
        await closeProcessLocalLoroWriterLegacy();
      } catch (cause) {
        failures.push(cause);
      }
    }
    if (failures.length)
      throw new AggregateError(failures, 'Fleet shutdown retains unresolved workspace resources');
    await this.finishGlobalShutdown();
  }

  private finishGlobalShutdown(): Promise<void> {
    return (this.globalShutdownReceipt ??= this.finishGlobalShutdownOnce());
  }

  private async finishGlobalShutdownOnce(): Promise<void> {
    // Pairing uses native stores outside a started workspace. Join those owners
    // before retiring the account's cloud port; cancelled socket waiters do not
    // mean their ledger/key operations have settled.
    await Promise.allSettled(
      [...this.e2eeActivationInFlight.values()]
        .map((flight) => flight.completion)
        .concat([...this.e2eeResets.values()].map((work) => work.then(() => undefined)))
        .concat(
          this.rejectedMachineAccessSettlement
            ? [this.rejectedMachineAccessSettlement.then(() => undefined)]
            : []
        )
        .concat(this.remoteActivationCompletion ? [this.remoteActivationCompletion] : [])
    );
    await this.workspaceWatchCoordinator.dispose();
    await this.cloudPort.dispose();
    await disposeDefaultGitHostService().catch(() => undefined);
    // Retire the machine-wide shared Sorbet ACP service once at daemon shutdown
    // (never when only a single workspace stops) so install-tree file locks
    // release cleanly even if 0 workspaces were mounted.
    try {
      const retired = await retireSorbetAcpService();
      this.logger.debug(
        `[sorbet-acp-service] Global retire ${retired ? 'acknowledged' : 'not acknowledged'}`
      );
    } catch {
      // Best-effort exit path; never fail daemon shutdown.
    }

    this.terminalPtyService.closeAll();
    await this.tonboHold.stop();
  }

  /**
   * The server's mode field cannot downgrade a workspace this machine holds an
   * encrypted pairing binding for. Returns the IDs whose readable binding
   * contradicts the row; the binding and encrypted data stay untouched. A row
   * whose binding cannot be read is not reported here: its opener refuses it with
   * the original error and the ordinary startup retry rereads the binding.
   */
  private screenRetainedModes(
    workspaces: readonly { id: string; contentMode?: string; genesisHash?: string }[]
  ): Set<string> {
    const conflicts = new Set<string>();
    for (const workspace of workspaces) {
      const verdict = classifyRetainedE2eeMode(this.userId, workspace);
      if (verdict.kind !== 'conflict') continue;
      conflicts.add(workspace.id);
      if (!this.modeConflictWorkspaceIds.has(workspace.id)) this.reportModeConflict(verdict.error);
    }
    for (const workspaceId of this.modeConflictWorkspaceIds)
      if (!conflicts.has(workspaceId))
        this.runtimeStateReporter.clearIssue(`e2ee_mode_conflict:${workspaceId}`);
    this.modeConflictWorkspaceIds = conflicts;
    return conflicts;
  }

  /** The opener could not read this workspace's pairing binding. The workspace stays
   * closed to plaintext; retries back off from 10 seconds to 5 minutes. */
  private recordUnreadableBinding(
    workspace: WorkspaceListItem,
    error: E2eeBindingUnreadableError
  ): void {
    const code = error.code ?? 'unknown';
    for (const [other, ids] of this.unreadableBindings)
      if (other !== code) this.dropUnreadableBinding(other, ids, workspace.id);
    const ids = this.unreadableBindings.get(code) ?? new Set<string>();
    this.unreadableBindings.set(code, ids.add(workspace.id));
    if (!this.unreadableBindingStacksLogged.has(code)) {
      this.unreadableBindingStacksLogged.add(code);
      this.logger.warn(`[fleet] ${formatErrorMessage(error, { includeStack: true })}`);
    } else {
      this.logger.debug(`[fleet] ${error.message}`);
    }
    this.runtimeStateReporter.upsertIssue({
      code: `e2ee_binding_unreadable:${code}`,
      severity: 'warning',
      recoverable: true,
      message: `Encrypted pairing bindings could not be read (${code}) for ${ids.size} workspace(s). Lody retries and keeps them closed to unencrypted access meanwhile.`,
    });
    const delayMs = this.unreadableBindingDelayMs.get(workspace.id) ?? 10_000;
    this.unreadableBindingDelayMs.set(workspace.id, Math.min(delayMs * 2, 5 * 60_000));
    this.scheduleRetry(workspace, delayMs);
  }

  private clearUnreadableBinding(workspaceId: string): void {
    this.unreadableBindingDelayMs.delete(workspaceId);
    for (const [code, ids] of this.unreadableBindings)
      this.dropUnreadableBinding(code, ids, workspaceId);
  }

  private dropUnreadableBinding(code: string, ids: Set<string>, workspaceId: string): void {
    if (!ids.delete(workspaceId) || ids.size) return;
    this.unreadableBindings.delete(code);
    this.runtimeStateReporter.clearIssue(`e2ee_binding_unreadable:${code}`);
  }

  private reportModeConflict(conflict: E2eeModeConflictError): void {
    this.logger.error(`[fleet] ${conflict.message}`);
    this.runtimeStateReporter.upsertIssue({
      code: `e2ee_mode_conflict:${conflict.workspaceId}`,
      severity: 'error',
      recoverable: true,
      message: conflict.message,
    });
  }

  private async applyWorkspaceList(
    next: WorkspaceListItem[],
    options: { retainRunningWorkspaceIds?: Set<string> } = {}
  ): Promise<void> {
    if (this.stopped) return;

    const previousDesired = new Map(this.desiredWorkspaces);
    this.desiredWorkspaces.clear();
    for (const workspace of next) {
      const prior = previousDesired.get(workspace.id);
      if (
        prior &&
        this.quarantinedWorkspaceIds.has(workspace.id) &&
        (prior.contentMode !== workspace.contentMode || prior.role !== workspace.role)
      ) {
        this.quarantinedWorkspaceIds.delete(workspace.id);
        this.failedStartWorkspaceIds.delete(workspace.id);
        this.startRetryDelayMs.delete(workspace.id);
      }
      this.desiredWorkspaces.set(workspace.id, workspace);
      const runtime = this.runtimes.get(workspace.id);
      if (runtime && !keepsEncryptedMode(runtime.workspace, workspace)) {
        runtime.workspace = workspace;
      }
    }

    const nextIds = new Set(this.desiredWorkspaces.keys());
    const prevIds = new Set([
      ...this.runtimes.keys(),
      ...this.retryTimers.keys(),
      ...this.startInFlight.keys(),
      ...this.waitingForPairing,
      ...this.quarantinedWorkspaceIds,
      ...this.failedStartWorkspaceIds,
    ]);

    for (const workspaceId of prevIds) {
      if (nextIds.has(workspaceId)) continue;
      this.waitingForPairing.delete(workspaceId);
      this.quarantinedWorkspaceIds.delete(workspaceId);
      this.failedStartWorkspaceIds.delete(workspaceId);
      this.startRetryDelayMs.delete(workspaceId);
      this.runtimeStateReporter.clearIssue(`workspace_start_failed:${workspaceId}`);
      if (options.retainRunningWorkspaceIds?.has(workspaceId) && this.runtimes.has(workspaceId)) {
        continue;
      }
      if (this.cleanupOwners.has(workspaceId) || this.startupCleanupOwners.has(workspaceId))
        await this.retryWorkspaceCleanup(workspaceId);
      else await this.stopWorkspace(workspaceId);
    }

    // Workspace repos are independent SQLite databases. Start up to
    // FLEET_WORKSPACE_START_CONCURRENCY workspaces via a sliding worker pool so
    // one slow workspace never head-of-line blocks remaining workspaces from
    // starting and registering machine access.
    const workspacesToStart = next.filter(
      (workspace) =>
        !this.runtimes.has(workspace.id) &&
        !this.waitingForPairing.has(workspace.id) &&
        !this.quarantinedWorkspaceIds.has(workspace.id)
    );
    let nextWorkspaceIndex = 0;
    const workerCount = Math.min(FLEET_WORKSPACE_START_CONCURRENCY, workspacesToStart.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (!this.stopped && nextWorkspaceIndex < workspacesToStart.length) {
          const workspace = workspacesToStart[nextWorkspaceIndex++];
          if (workspace) {
            await this.startWorkspace(workspace);
          }
        }
      })
    );

    this.runtimeStateReporter.clearIssue('workspace_list_apply_failed');
    this.refreshRuntimeState();
  }

  /**
   * Synchronous access verdict for one running workspace. The latest remote
   * snapshot wins as soon as it arrives; before the first one, the cached entry
   * the runtime was bootstrapped from stands. A subscription error keeps the
   * last authorized snapshot: only a confirmed revocation or token rejection denies.
   */
  readWorkspaceAccess(workspaceId: string): DaemonWorkspaceAccess {
    if (this.invalidTokenReported) return { status: 'unauthorized' };
    const remote = this.lastValidWorkspaceListResult;
    const workspace = remote
      ? remote.workspaces.find((candidate) => candidate.id === workspaceId)
      : this.desiredWorkspaces.get(workspaceId);
    if (!workspace) return remote ? { status: 'revoked' } : { status: 'unknown' };
    // A listing that contradicts this machine's encrypted binding neither revokes
    // nor relabels it: a running encrypted runtime keeps its own verified mode.
    const running = this.runtimes.get(workspaceId)?.workspace;
    if (running && keepsEncryptedMode(running, workspace))
      return { status: 'authorized', workspace: running };
    if (this.modeConflictWorkspaceIds.has(workspaceId)) return { status: 'unknown' };
    return { status: 'authorized', workspace };
  }

  private async applyRemoteWorkspaceList(result: AuthorizedWorkspaceList): Promise<void> {
    const remoteBridge = this.remoteBridge;
    if (!remoteBridge) {
      throw new Error('Cloud workspace access is configured without a Streams bridge');
    }
    // The subscription re-fires on every reactive change; only repeat the remote
    // bridge reconcile when the meaningful workspace set actually changed.
    // Contradicted rows stay listed for authorization and revocation, but never
    // start, relabel a runtime or rewrite their cached row. Unreadable bindings are
    // not verdicts: those rows continue to start, where the opener refuses and retries.
    const conflicts = this.screenRetainedModes(result.workspaces);
    const signature = JSON.stringify({
      conflicts: [...conflicts].sort(),
      userId: result.userId,
      machineId: this.machineId,
      machineName: this.machineName,
      workspaces: result.workspaces.map((workspace) => [
        workspace.id,
        workspace.name,
        workspace.slug,
        workspace.role,
        workspace.contentMode,
        workspace.genesisHash,
      ]),
    });
    // A valid workspace list means the control plane is reachable again; cancel
    // any pending offline grace timer before it detaches the data plane.
    this.cancelScheduledRemoteBridgeOffline();
    let revokedRunningWorkspaceIds = new Set<string>();
    let encryptedCacheUnavailable = false;
    if (signature !== this.lastCachedWorkspaceSignature) {
      const reconcile = await remoteBridge.reconcileOnline({
        workspaces: [...result.workspaces],
        heldWorkspaceIds: conflicts,
        runningWorkspaceIds: this.runtimes.keys(),
      });
      revokedRunningWorkspaceIds = reconcile.revokedRunningWorkspaceIds;
      for (const workspace of result.workspaces) {
        this.remoteRevokedWorkspaceIds.delete(workspace.id);
      }
      for (const workspaceId of revokedRunningWorkspaceIds) {
        this.remoteRevokedWorkspaceIds.add(workspaceId);
      }
      encryptedCacheUnavailable = !!reconcile.encryptedCatalogError;
      if (encryptedCacheUnavailable) {
        // Authorization/revocation already used the current remote result.
        // Only the failed encrypted cache remains pending, without preventing
        // healthy workspaces from starting or attaching.
        this.runtimeStateReporter.upsertIssue({
          code: 'encrypted_workspace_catalog_unavailable',
          severity: 'warning',
          recoverable: true,
          message:
            'Encrypted workspace cache is unavailable. Its files have been preserved; retry after local storage recovers.',
        });
      } else {
        this.lastCachedWorkspaceSignature = signature;
        this.runtimeStateReporter.clearIssue('encrypted_workspace_catalog_unavailable');
      }
    }
    await this.applyWorkspaceList(
      result.workspaces.filter((workspace) => !conflicts.has(workspace.id)),
      { retainRunningWorkspaceIds: new Set([...this.remoteRevokedWorkspaceIds, ...conflicts]) }
    );
    await remoteBridge.attachAllowedRuntimes(result.workspaces.map((workspace) => workspace.id));
    this.refreshRuntimeState();
    // A full apply succeeded; drop any pending reconcile retry + reset backoff.
    if (encryptedCacheUnavailable) this.scheduleReconcileRetry();
    else this.clearReconcileRetry();
    this.runtimeStateReporter.clearIssue('workspace_list_apply_failed');
  }

  private scheduleReconcileRetry(): void {
    if (this.stopped || this.reconcileRetryTimer || !this.lastValidWorkspaceListResult) {
      return;
    }
    const delayMs = this.reconcileRetryDelayMs || FLEET_RECONCILE_RETRY_INITIAL_DELAY_MS;
    this.reconcileRetryDelayMs = Math.min(delayMs * 2, FLEET_RECONCILE_RETRY_MAX_DELAY_MS);
    const timer = setTimeout(() => {
      this.reconcileRetryTimer = null;
      const result = this.lastValidWorkspaceListResult;
      if (this.stopped || !result) {
        return;
      }
      void this.applyRemoteWorkspaceList(result).catch((error: unknown) => {
        this.logger.warn(`[fleet] Reconcile retry failed: ${formatErrorMessage(error)}`);
        this.scheduleReconcileRetry();
      });
    }, delayMs);
    timer.unref?.();
    this.reconcileRetryTimer = timer;
  }

  private clearReconcileRetry(): void {
    if (this.reconcileRetryTimer) {
      clearTimeout(this.reconcileRetryTimer);
      this.reconcileRetryTimer = null;
    }
    this.reconcileRetryDelayMs = 0;
  }

  private isIdentityRestoreIdle(): boolean {
    return (
      !this.identityRestorePending &&
      !this.stopped &&
      this.startInFlight.size === 0 &&
      [...this.runtimes.values()].every(({ lody }) => lody.isMachineIdentityRestoreIdle())
    );
  }

  /** A start may proceed only for a desired workspace that is not waiting for a
   * fresh identity; re-checked after every await in startWorkspace. */
  private mayStart(workspaceId: string): boolean {
    return (
      !this.stopped &&
      !this.identityRestorePending &&
      !this.e2eeResets.has(workspaceId) &&
      this.desiredWorkspaces.has(workspaceId) &&
      !this.waitingForPairing.has(workspaceId)
    );
  }

  /** Hold a workspace until a fresh identity activates: cancel any queued startup
   * retry so nothing reopens it with the retained, revoked device credential. */
  private parkForPairing(workspaceId: string): void {
    this.waitingForPairing.add(workspaceId);
    const retryTimer = this.retryTimers.get(workspaceId);
    if (retryTimer) {
      clearTimeout(retryTimer);
      this.retryTimers.delete(workspaceId);
    }
    this.refreshRuntimeState();
  }

  /**
   * Remote pairing step 3: the service started at admission. Keep the workspace parked
   * while bounded activation rounds wait for the key, then start it normally. Waiting
   * raises no issue; only an activation that can never succeed for this identity does.
   */
  private finishRemoteActivation(activation: CliE2eeRemoteActivation): void {
    const workspaceId = activation.workspaceId;
    const reference = `${activation.accountId}/${workspaceId}`;
    this.parkForPairing(workspaceId);
    const cloud = this.cloudPort.e2ee;
    if (!cloud) return;
    const abort = new AbortController();
    this.remoteActivationAbort = abort;
    this.logger.info(
      `[fleet] Encrypted workspace ${reference} is approved; waiting in the background for its workspace key.`
    );
    this.remoteActivationCompletion = (async () => {
      const { finishRemoteMachineActivation } = await import('./e2ee/remote-pairing');
      const outcome = await finishRemoteMachineActivation({
        activation,
        cloud,
        signal: abort.signal,
        onRetry: (code, delayMs) =>
          this.logger.debug(
            `[fleet] Encrypted workspace ${reference} still waiting for its key (${code}); next check in ${Math.round(delayMs / 1000)}s.`
          ),
      });
      if (this.stopped) return;
      if (outcome.status === 'stopped') {
        const message = `Encrypted workspace ${reference} cannot finish pairing (${outcome.code}). Create a new pairing command in the Lody app and run it on this machine.`;
        this.logger.error(`[fleet] ${message}`);
        this.runtimeStateReporter.upsertIssue({
          code: `e2ee_pairing_failed:${workspaceId}`,
          severity: 'error',
          recoverable: false,
          message,
        });
        return;
      }
      this.logger.info(`[fleet] Encrypted workspace ${reference} installed its key; starting it.`);
      await this.startInFlight.get(workspaceId);
      this.waitingForPairing.delete(workspaceId);
      const workspace = this.desiredWorkspaces.get(workspaceId);
      if (workspace && this.mayStart(workspaceId)) void this.startWorkspace(workspace);
      this.refreshRuntimeState();
    })().catch((error: unknown) => {
      if (abort.signal.aborted) return;
      this.logger.warn(
        `[fleet] Background key wait for ${reference} ended: ${formatErrorMessage(error)}`
      );
    });
  }

  /** A promoted encrypted owner is handed only to a start that registers its
   * `startInFlight` synchronously, so reset and shutdown always see its owner. */
  private canAdoptPromotedWorkspace(workspaceId: string): boolean {
    return (
      this.mayStart(workspaceId) &&
      !this.startupCleanupOwners.has(workspaceId) &&
      !this.cleanupOwners.has(workspaceId) &&
      !this.runtimes.has(workspaceId) &&
      !this.startInFlight.has(workspaceId)
    );
  }

  private async startWorkspace(
    workspace: WorkspaceListItem,
    options: { encryptedWorkspace?: CliE2eeWorkspaceLegacy } = {}
  ): Promise<void> {
    let handed = options.encryptedWorkspace;
    if (handed && !this.canAdoptPromotedWorkspace(workspace.id)) {
      const unused = handed;
      handed = undefined;
      await unused.close().catch((cause: unknown) => {
        this.logger.warn(
          `[fleet] Closing an unused encrypted owner failed: ${formatErrorMessage(cause)}`
        );
      });
    }
    if (!this.mayStart(workspace.id)) return;
    if (this.startupCleanupOwners.has(workspace.id) || this.cleanupOwners.has(workspace.id)) {
      try {
        await this.retryWorkspaceCleanup(workspace.id);
      } catch (cause) {
        this.logger.warn(`[fleet] Startup recovery failed: ${formatErrorMessage(cause)}`);
        this.scheduleRetry(workspace);
        return;
      }
      if (!this.mayStart(workspace.id)) return;
    }
    if (this.runtimes.has(workspace.id)) return;

    const retryTimer = this.retryTimers.get(workspace.id);
    if (retryTimer) {
      clearTimeout(retryTimer);
      this.retryTimers.delete(workspace.id);
      this.refreshRuntimeState();
    }

    const inFlight = this.startInFlight.get(workspace.id);
    if (inFlight) {
      await inFlight;
      if (this.runtimes.has(workspace.id)) return;
      if (!this.mayStart(workspace.id)) return;
    }

    const task = (async () => {
      const workspaceLabel = workspace.slug?.trim() || workspace.name || workspace.id;
      const workspaceLogger = this.logger.child({
        workspaceId: workspace.id,
        workspaceName: workspaceLabel,
      });

      let lody: Lody | null = null;
      let accessLost = false;
      let stopSchedules: (() => Promise<void>) | undefined;
      let stopAutomations: (() => Promise<void>) | undefined;
      let stopCoordinatorTriggers: (() => void | Promise<void>) | undefined;
      let stopBotCollabRequests: (() => void | Promise<void>) | undefined;
      let partialPoller: PrPollerWorkspaceHandle | undefined;
      const workspaceStartAt = Date.now();
      try {
        lody = await Lody.create({
          resolveStandalonePluginOperation: this.resolveStandalonePluginOperation,
          logger: workspaceLogger,
          localPlugin: workspace.id === this.pluginWorkspaceId ? () => this.plugins : undefined,
          enableLocalPlugin:
            workspace.contentMode !== 'e2ee' && workspace.id !== this.pluginWorkspaceId,
          onEncryptedAuthorityConfirmed: (startedAt) =>
            this.confirmEncryptedAuthority(workspace.id, startedAt),
          onEncryptedWindowNotice: (active, window) => {
            const code = `e2ee_access_unconfirmed:${workspace.id}`;
            this.runtimeStateReporter.setE2eeAccessWindow(
              workspace.id,
              active ? window : undefined
            );
            if (active)
              this.runtimeStateReporter.upsertIssue({
                code,
                severity: 'warning',
                recoverable: true,
                message:
                  'Encrypted workspace access could not be confirmed. Lody is working from the verified ledger on this machine.',
              });
            else this.runtimeStateReporter.clearIssue(code);
          },
          onStorageWriteFailure: () => this.runtimeStateReporter.reportStorageWriteFailure(),
          onDuplicateMachineChange: (duplicate) => {
            const code = `${DUPLICATE_MACHINE_ID_ISSUE_CODE}:${workspace.id}`;
            if (duplicate)
              this.runtimeStateReporter.upsertIssue({
                code,
                severity: 'warning',
                recoverable: true,
                message: `Another computer is running Lody with this machine's ID in ${workspaceLabel}. Both may run the same tasks; quit Lody on one of them.`,
              });
            else this.runtimeStateReporter.clearIssue(code);
          },
          onInboxAvailabilityChange: (message) => {
            const code = `inbox_unavailable:${workspace.id}`;
            if (message)
              this.runtimeStateReporter.upsertIssue({
                code,
                severity: 'warning',
                recoverable: true,
                message,
              });
            else this.runtimeStateReporter.clearIssue(code);
          },
          onEncryptedAccessLost: async (owner, reason) => {
            // Either loss stops this owner and any start still in flight for it.
            accessLost = true;
            if (this.cloudPort.e2eeMachineScope?.workspaceId === workspace.id) {
              const removal = owner.encryptedRemovalCleanup();
              this.pairedMachineRemoval = removal;
              const release = () => {
                if (this.pairedMachineRemoval === removal) this.pairedMachineRemoval = undefined;
              };
              void removal.then(release, release);
            }
            const state = this.runtimes.get(workspace.id);
            if (!state || state.lody === owner) {
              // Only a removed member loses the workspace. A revoked machine identity
              // keeps the binding and waits for re-enrolment; it never restarts with
              // the revoked identity.
              if (reason === 'member-removed') this.desiredWorkspaces.delete(workspace.id);
              else this.parkForPairing(workspace.id);
            }
            if (state?.lody === owner) {
              try {
                await this.stopWorkspace(workspace.id);
              } catch (cause) {
                if (!owner.documentManager?.canDrainDeferredEncryptedCleanup?.(cause)) throw cause;
                await owner.documentManager.waitForDeferredEncryptedCleanup(cause);
                await this.retryWorkspaceCleanup(workspace.id);
                this.refreshRuntimeState();
              }
            } else await owner.cleanup();
          },
          builtinAgentConfigCliTypes: this.builtinAgentConfigCliTypes,
          supportRegistryAgentTypes: this.supportRegistryAgentTypes,
          workspaceId: workspace.id as WorkspaceId,
          remoteAutomation: {
            handshake: async () => {
              const nonce = this.runtimes.get(workspace.id)?.automations?.remoteControlNonce;
              return nonce
                ? {
                    type: 'machine/automation-control_response',
                    machineId: this.machineId,
                    success: true,
                    runtimeNonce: nonce,
                  }
                : {
                    type: 'machine/automation-control_response',
                    machineId: this.machineId,
                    success: false,
                    error: 'AUTOMATION_REMOTE_AUTH_UNAVAILABLE',
                  };
            },
            control: async (input) => {
              try {
                const automation = this.runtimes.get(workspace.id)?.automations;
                if (!automation) throw new Error('AUTOMATION_OWNER_UNAVAILABLE');
                const result = await automation.remoteControl(input);
                const { remoteAutomationResultSchema } = await import('@lody/shared/automations');
                return {
                  type: 'session/automation-control_response',
                  sessionId: input.sessionId,
                  success: true,
                  result: remoteAutomationResultSchema.parse(result),
                };
              } catch (error) {
                const message = error instanceof Error ? error.message : '';
                return {
                  type: 'session/automation-control_response',
                  sessionId: input.sessionId,
                  success: false,
                  error: /^AUTOMATION_[A-Z_]+$/.test(message)
                    ? message
                    : 'AUTOMATION_CONTROL_FAILED',
                };
              }
            },
          },
          contentMode: workspace.contentMode,
          genesisHash: workspace.genesisHash,
          workspaceSlug: workspace.slug ?? undefined,
          readWorkspaceAccess: () => this.readWorkspaceAccess(workspace.id),
          tonboHold: this.tonboHold,
          token: this.cliToken,
          userId: this.userId,
          machineId: this.machineId,
          machineName: this.machineName,
          cloudPort: this.cloudPort,
          localWorkspaceCatalog: this.localWorkspaceCatalog,
          memoryPressure: this.memoryPressure,
          machineLifecycleCapability: this.machineLifecycleCapability,
          hostsEncryptedWorkspace: () =>
            [...this.runtimes.values()].some((runtime) => runtime.workspace.contentMode === 'e2ee'),
          prepareManagedUpgrade: this.prepareManagedUpgrade,
          closeSessionTerminals: (sessionId) => this.terminalPtyService.closeSession(sessionId),
          hasSessionTerminals: (sessionId, workdir) =>
            workdir
              ? this.terminalPtyService.hasActiveTerminalForWorkdir(workdir, sessionId)
              : this.terminalPtyService.list(sessionId).length > 0,
          readHostedPresenceStates: () => this.readHostedPresenceStates(),
          cleanupLocalProjectWorktreeSetupIfUnreferenced: (localProjectId) =>
            this.cleanupLocalProjectWorktreeSetupIfUnreferenced(localProjectId),
          onFatalAuthFailure: this.onFatalAuthFailure,
          onProcessLifecycleAction: this.onProcessLifecycleAction,
          isMachineIdentityRestoreIdle: () => this.isIdentityRestoreIdle(),
          sealMachineIdentityRestore: () => {
            if (!this.isIdentityRestoreIdle()) return false;
            this.identityRestorePending = true;
            for (const { lody } of this.runtimes.values()) lody.stopNewIdentityRestoreDispatch();
            return true;
          },
          workspaceWatchCoordinator: this.workspaceWatchCoordinator,
          encryptedWorkspace: handed,
          retireSorbetOnCleanup: false,
        });
        // The opener read the binding: any earlier unreadable episode has ended.
        this.clearUnreadableBinding(workspace.id);

        if (!this.mayStart(workspace.id) || accessLost) {
          await lody.cleanup();
          return;
        }

        await lody.start();

        if (!this.mayStart(workspace.id) || accessLost) {
          await lody.cleanup();
          return;
        }

        const startedLody = lody;
        const prPollerWorkspace = (partialPoller = createLodyPrPollerWorkspace({
          documentManager: startedLody.documentManager,
          workspaceId: workspace.id,
          userId: this.userId,
          machineId: this.machineId,
          githubTokens:
            workspace.contentMode === 'e2ee'
              ? encryptedGithubTokenPort(this.cloudPort.githubTokens, this.userId)
              : this.cloudPort.githubTokens,
          prAssociation: workspace.contentMode === 'e2ee' ? null : this.cloudPort.prAssociation,
          logger: workspaceLogger,
          workflowObservationOwners: () =>
            this.runtimes.get(workspace.id)?.automations?.workflowObservationOwners() ?? new Set(),
          deliveryObservationOwners: () =>
            this.runtimes.get(workspace.id)?.automations?.deliveryObservationOwners() ?? new Set(),
          onPullRequestMetaWritten: async () => {
            await this.runtimes.get(workspace.id)?.automations?.wake();
          },
          recordWorkflowObservations: async (...args) => {
            await this.runtimes.get(workspace.id)?.automations?.recordWorkflowObservations(...args);
          },
          recordObservations: async (...args) => {
            const runtime = this.runtimes.get(workspace.id);
            await runtime?.automations?.recordObservations(...args);
            const [meta, , observations, , members] = args;
            await runtime?.lody
              .syncBotPrObservations?.(meta, observations, members)
              .catch((error) => {
                workspaceLogger.debug(
                  `[bot-domain-cards] PR observation sync skipped: ${formatErrorMessage(error)}`
                );
              });
          },
        }));
        // Scheduled automation: this machine runs the schedules it owns, so
        // entrusted work continues while nobody is looking.
        const schedules: ScheduleWorkspaceHandle = !workspaceSupports(
          { mode: workspace.contentMode === 'e2ee' ? 'protected' : 'plaintext' },
          'schedules'
        )
          ? {
              evaluate: async () => {},
              dispose: async () => {},
            }
          : await createScheduleWorkspace({
              manager: startedLody.documentManager,
              workspace,
              auth: {
                token: this.cliToken,
                userId: this.userId,
                userName: '',
                userEmail: '',
                machineId: this.machineId,
                machineName: this.machineName,
              },
              localOnly: this.localPlatform,
              isEncryptedWorkspace: workspace.contentMode === 'e2ee',
              tonboHold: this.tonboHold,
              authorize: (request) => startedLody.authorizeScheduleExecution(request),
              authorizeMember: async ({ ownerId, localProjectId }) => {
                const verdict = await this.cloudPort.access.verifyMachineAccess({
                  workspaceId: workspace.id as WorkspaceId,
                  machineId: this.machineId,
                  requesterUserId: ownerId,
                  ...(localProjectId ? { localProjectId } : {}),
                });
                return verdict.allowed;
              },
              logger: workspaceLogger,
              hasSessionWork: (sessionId) => startedLody.hasAutomationSessionWork(sessionId),
              dispatchQuotaSchedule: async (run, prepared) => {
                const automation = this.runtimes.get(workspace.id)?.automations;
                if (!automation)
                  throw new ScheduleConfigurationError('AUTOMATION_OWNER_UNAVAILABLE');
                return automation.dispatchQuotaSchedule(run, prepared);
              },
              hasSessionTurnWork: (sessionId) => startedLody.hasAutomationTurnWork(sessionId),
              // Without the automation owner, capacity is unknown and runs dispatch as usual.
              capacityRetryAt: async (run) =>
                await this.runtimes.get(workspace.id)?.automations?.capacityRetryAt(run),
            });
        stopSchedules = schedules.dispose;
        const automationsSupported = workspaceSupports(
          { mode: workspace.contentMode === 'e2ee' ? 'protected' : 'plaintext' },
          'automations'
        );
        const automations = !automationsSupported
          ? undefined
          : await createAutomationWorkspaceLegacy({
              lody: startedLody,
              workspace,
              logger: workspaceLogger,
              verifyRemoteControl: this.remoteAutomationVerifier(workspace),
              tonboHold: this.tonboHold,
              auth: {
                token: this.cliToken,
                userId: this.userId,
                userName: '',
                userEmail: '',
                machineId: this.machineId,
                machineName: this.machineName,
              },
            }).catch((cause) => {
              workspaceLogger.error(
                'Automations could not start; the Host will retry while manual sessions remain available.',
                cause
              );
              return undefined;
            });
        stopAutomations = automations?.dispose;
        let botTriggers: BotTriggerService | undefined;
        try {
          botTriggers = new BotTriggerService({
            workspaceId: workspace.id as WorkspaceId,
            machineId: this.machineId,
            userId: this.userId,
            manager: startedLody.documentManager,
            logger: workspaceLogger,
            enqueueSessionCheck: (sessionId) => startedLody.enqueueSessionCheck?.(sessionId),
            mediaStore: startedLody.getBotChannelMediaStore?.(),
            credentialProviders: [
              {
                authKind: 'github',
                resolve: async (repoFullName) => {
                  const cred = await prPollerWorkspace?.resolveCredential(repoFullName);
                  return cred ? { token: cred.token, source: cred.source, raw: cred } : null;
                },
                invalidate: (repoFullName, credential) => {
                  if (credential.raw) {
                    prPollerWorkspace?.invalidateCredential(
                      repoFullName,
                      credential.raw as Parameters<
                        NonNullable<typeof prPollerWorkspace>['invalidateCredential']
                      >[1]
                    );
                  }
                },
              },
            ],
          });
          startedLody.setBotTriggers?.(botTriggers);
          stopCoordinatorTriggers = async () => {
            startedLody.setBotTriggers?.(undefined);
            await botTriggers?.dispose();
          };
          botTriggers.start();
        } catch (triggerInitErr) {
          startedLody.setBotTriggers?.(undefined);
          await Promise.resolve()
            .then(() => botTriggers?.dispose())
            .catch(() => undefined);
          botTriggers = undefined;
          stopCoordinatorTriggers = undefined;
          workspaceLogger.warn(
            `Coordinator triggers failed to initialize: ${formatErrorMessage(triggerInitErr)}`
          );
        }
        let botCollabRequests: BotCollabRequestService | undefined;
        try {
          const collabUserResolver = new SessionUserResolver(
            workspaceLogger,
            workspace.id as WorkspaceId,
            (targetUserId) =>
              this.cloudPort.access.resolveWorkspaceUser({
                workspaceId: workspace.id as WorkspaceId,
                userId: targetUserId,
              }),
            this.userId
          );
          botCollabRequests = new BotCollabRequestService({
            workspaceId: workspace.id as WorkspaceId,
            machineId: this.machineId,
            userId: this.userId,
            manager: startedLody.documentManager,
            logger: workspaceLogger,
            enqueueSessionCheck: (sessionId) => startedLody.enqueueSessionCheck?.(sessionId),
            resolveUserDisplayName: (targetUserId) =>
              collabUserResolver.resolveDisplayName(targetUserId),
            attachments: startedLody.createBotCollabAttachmentPort?.(),
          });
          startedLody.setBotCollabRequests?.(botCollabRequests);
          stopBotCollabRequests = async () => {
            startedLody.setBotCollabRequests?.(undefined);
            await botCollabRequests?.dispose();
          };
          void botCollabRequests.start();
        } catch (collabInitErr) {
          startedLody.setBotCollabRequests?.(undefined);
          await Promise.resolve()
            .then(() => botCollabRequests?.dispose())
            .catch(() => undefined);
          botCollabRequests = undefined;
          stopBotCollabRequests = undefined;
          workspaceLogger.warn(
            `Bot collaboration request service failed to initialize: ${formatErrorMessage(collabInitErr)}`
          );
        }
        const botInbox = new BotInboxService({
          workspaceId: workspace.id as WorkspaceId,
          machineId: this.machineId,
          userId: this.userId,
          manager: startedLody.documentManager,
          logger: workspaceLogger,
          enqueueSessionCheck: (sessionId) => startedLody.enqueueSessionCheck?.(sessionId),
          resolveGitHubToken: (repoFullName) =>
            resolveBotGitHubToken({
              repoFullName,
              ...(botTriggers
                ? {
                    resolveWorkspaceCredential: (scope) =>
                      botTriggers.resolveCredential('github', scope),
                  }
                : {}),
            }),
        });
        const botQuestion = new BotQuestionService({
          workspaceId: workspace.id as WorkspaceId,
          machineId: this.machineId,
          userId: this.userId,
          manager: startedLody.documentManager,
          logger: workspaceLogger,
          enqueueSessionCheck: (sessionId) => startedLody.enqueueSessionCheck?.(sessionId),
        });
        const runtime: WorkspaceRuntimeState = {
          workspace,
          lody: startedLody,
          prPollerWorkspace,
          schedules,
          automations,
          botTriggers,
          botCollabRequests,
          botInbox,
          botQuestion,
          automationsRetryAt:
            !automationsSupported || automations ? undefined : Date.now() + 60_000,
        };
        this.runtimes.set(workspace.id, runtime);
        if (prPollerWorkspace) this.prStatusPoller.registerWorkspace(prPollerWorkspace);
        void this.remoteBridge?.attachRuntimeIfAllowed(workspace.id);
        this.logger.debug(`[fleet] Connected workspace: ${workspaceLabel} (${workspace.id})`);
        this.logger.debug(
          `[startup] Workspace runtime ready workspaceId=${workspace.id} durationMs=${
            Date.now() - workspaceStartAt
          }`
        );
        this.startRetryDelayMs.delete(workspace.id);
        this.failedStartWorkspaceIds.delete(workspace.id);
        this.quarantinedWorkspaceIds.delete(workspace.id);
        this.runtimeStateReporter.clearIssue(`workspace_start_failed:${workspace.id}`);
        this.refreshRuntimeState();
        // Observation is not a prerequisite for pollers, schedules or runtime readiness.
        // Keep its lifetime with this runtime so shutdown never closes its document mid-write.
        const stop = new AbortController();
        const done = reconcileMachineLocalProjectRootPaths(
          startedLody.documentManager.repo,
          workspace.id as WorkspaceId,
          this.machineId,
          startedLody.documentManager,
          stop.signal,
          { verifyProjectIdentity: startedLody.documentManager.isEncryptedWorkspace?.() === true }
        ).catch((error: unknown) => {
          workspaceLogger.warn(`Failed to reconcile local projects: ${formatErrorMessage(error)}`);
        });
        runtime.localProjectReconciliation = { stop, done };
      } catch (error) {
        if (lody) {
          const retained = lody;
          const owner = workspaceCleanupOwnerLegacy([
            async () => {
              retained.setBotTriggers?.(undefined);
              retained.setBotCollabRequests?.(undefined);
              const results = await Promise.allSettled([
                Promise.resolve().then(() => stopCoordinatorTriggers?.()),
                Promise.resolve().then(() => stopBotCollabRequests?.()),
                Promise.resolve().then(() => stopAutomations?.()),
              ]);
              const rejected = results.filter(
                (result): result is PromiseRejectedResult => result.status === 'rejected'
              );
              if (rejected.length === 1) throw rejected[0]!.reason;
              if (rejected.length > 1) {
                throw new AggregateError(
                  rejected.map((result) => result.reason),
                  'Failed disposing startup background services'
                );
              }
            },
            async () => {
              await stopSchedules?.();
            },
            () => retained.cleanup(),
            async () => {
              await partialPoller?.dispose();
            },
            async () => {
              this.startupCleanupOwners.delete(workspace.id);
            },
          ]);
          this.startupCleanupOwners.set(workspace.id, owner);
          try {
            await owner.run();
          } catch (cleanupCause) {
            const releaseFailure = new AggregateError(
              [error, cleanupCause],
              'Failed startup retains workspace resources',
              { cause: cleanupCause }
            );
            throw releaseFailure;
          }
        }
        throw error;
      }
    })()
      .catch((error: unknown) => {
        if (error instanceof E2eeModeConflictError) {
          // A readable contradicting binding is final until a consistent list
          // restarts it. Unreadable bindings are retried below.
          if (!this.modeConflictWorkspaceIds.has(workspace.id)) this.reportModeConflict(error);
          this.modeConflictWorkspaceIds.add(workspace.id);
          return;
        }
        if (error instanceof E2eeBindingUnreadableError) {
          this.recordUnreadableBinding(workspace, error);
          return;
        }
        if (
          workspace.contentMode === 'e2ee' &&
          error instanceof Error &&
          (error.message === 'e2ee_pairing_required' || error.message === 'e2ee_device_revoked')
        ) {
          this.waitingForPairing.add(workspace.id);
          this.failedStartWorkspaceIds.delete(workspace.id);
          this.quarantinedWorkspaceIds.delete(workspace.id);
          this.startRetryDelayMs.delete(workspace.id);
          this.runtimeStateReporter.clearIssue(`workspace_start_failed:${workspace.id}`);
          return;
        }
        const message = `[fleet] Failed to start workspace runtime ${workspace.id}: ${formatErrorMessage(
          error,
          { includeStack: true }
        )}`;
        this.failedStartWorkspaceIds.add(workspace.id);
        this.runtimeStateReporter.upsertIssue({
          code: `workspace_start_failed:${workspace.id}`,
          severity: 'warning',
          recoverable: true,
          message,
        });
        if (isPermanentLocalStoreError(error)) {
          if (!this.quarantinedWorkspaceIds.has(workspace.id)) {
            this.logger.warn(message);
          }
          this.quarantinedWorkspaceIds.add(workspace.id);
          this.startRetryDelayMs.delete(workspace.id);
          const existingTimer = this.retryTimers.get(workspace.id);
          if (existingTimer) {
            clearTimeout(existingTimer);
            this.retryTimers.delete(workspace.id);
          }
          return;
        }
        this.logger.warn(message);
        const delayMs =
          this.startRetryDelayMs.get(workspace.id) ?? FLEET_WORKSPACE_RETRY_INITIAL_DELAY_MS;
        this.startRetryDelayMs.set(
          workspace.id,
          Math.min(delayMs * 2, FLEET_WORKSPACE_RETRY_MAX_DELAY_MS)
        );
        this.scheduleRetry(workspace, delayMs);
      })
      .finally(() => {
        this.startInFlight.delete(workspace.id);
        this.refreshRuntimeState();
      });

    this.startInFlight.set(workspace.id, task);
    this.refreshRuntimeState();
    return await task;
  }

  private scheduleRetry(workspace: WorkspaceListItem, delayMs = 10_000): void {
    if (!this.mayStart(workspace.id)) return;
    if (this.retryTimers.has(workspace.id)) return;

    const timer = setTimeout(() => {
      this.retryTimers.delete(workspace.id);
      this.refreshRuntimeState();
      const desiredWorkspace = this.desiredWorkspaces.get(workspace.id);
      if (!desiredWorkspace || !this.mayStart(workspace.id)) return;
      void this.startWorkspace(desiredWorkspace);
    }, delayMs);
    timer.unref?.();
    this.retryTimers.set(workspace.id, timer);
    this.refreshRuntimeState();
  }

  private async stopWorkspace(workspaceId: string): Promise<void> {
    const retryTimer = this.retryTimers.get(workspaceId);
    if (retryTimer) {
      clearTimeout(retryTimer);
    }
    this.retryTimers.delete(workspaceId);
    this.startRetryDelayMs.delete(workspaceId);
    this.failedStartWorkspaceIds.delete(workspaceId);
    this.quarantinedWorkspaceIds.delete(workspaceId);
    this.clearUnreadableBinding(workspaceId);

    this.encryptedAuthorityConfirmedAt.delete(workspaceId);
    this.suspendedEncryptedWorkspaces.delete(workspaceId);
    // A stopped runtime no longer relies on its outage window.
    this.runtimeStateReporter.setE2eeAccessWindow(workspaceId, undefined);
    this.runtimeStateReporter.clearIssue(`e2ee_access_unconfirmed:${workspaceId}`);
    const state = this.runtimes.get(workspaceId);
    if (!state) return;
    await this.cleanupWorkspaceRuntime(state);
    this.refreshRuntimeState();
  }

  /** Remote automation control rides workspace Machine RPC, so it follows that policy. */
  private remoteAutomationVerifier(workspace: WorkspaceRuntimeState['workspace']) {
    return workspaceSupports(
      { mode: workspace.contentMode === 'e2ee' ? 'protected' : 'plaintext' },
      'rpc'
    )
      ? this.cloudPort.remoteAutomation?.verifyControl
      : undefined;
  }

  private ensureAutomations(state: WorkspaceRuntimeState): Promise<AutomationWorkspaceHandle> {
    if (
      !workspaceSupports(
        { mode: state.workspace.contentMode === 'e2ee' ? 'protected' : 'plaintext' },
        'automations'
      )
    )
      return Promise.reject(new Error('AUTOMATIONS_UNSUPPORTED_FOR_ENCRYPTED_WORKSPACE'));
    if (state.cleanupOwner) return Promise.reject(new Error('AUTOMATION_OWNER_CLOSING'));
    if (state.automations) return Promise.resolve(state.automations);
    if (state.automationsStart) return state.automationsStart;
    const pending = createAutomationWorkspaceLegacy({
      lody: state.lody,
      workspace: state.workspace,
      logger: this.logger,
      verifyRemoteControl: this.remoteAutomationVerifier(state.workspace),
      tonboHold: this.tonboHold,
      auth: {
        token: this.cliToken,
        userId: this.userId,
        userName: '',
        userEmail: '',
        machineId: this.machineId,
        machineName: this.machineName,
      },
    }).then((handle) => {
      state.automations = handle;
      state.automationsRetryAt = undefined;
      return handle;
    });
    state.automationsStart = pending;
    void pending.then(
      () => {
        state.automationsStart = undefined;
      },
      () => {
        state.automationsStart = undefined;
        state.automationsRetryAt = Date.now() + 60_000;
      }
    );
    return pending;
  }

  private cleanupWorkspaceRuntime(state: WorkspaceRuntimeState, recover = false): Promise<void> {
    if (state.cleanupReceipt && !recover) return state.cleanupReceipt;
    this.cleanupOwners.set(state.workspace.id, state);
    state.cleanupOwner ??= workspaceCleanupOwnerLegacy([
      async () => {
        state.lody.setBotTriggers?.(undefined);
        state.lody.setBotCollabRequests?.(undefined);
        const results = await Promise.allSettled([
          Promise.resolve().then(() => state.botTriggers?.dispose()),
          Promise.resolve().then(() => state.botCollabRequests?.dispose()),
          Promise.resolve()
            .then(() => state.automationsStart?.catch(() => undefined))
            .then(() => state.automations?.dispose()),
        ]);
        const rejected = results.filter(
          (result): result is PromiseRejectedResult => result.status === 'rejected'
        );
        if (rejected.length === 1) throw rejected[0]!.reason;
        if (rejected.length > 1) {
          throw new AggregateError(
            rejected.map((result) => result.reason),
            'Failed disposing workspace background services'
          );
        }
      },
      async () => {
        state.localProjectReconciliation?.stop.abort();
        await state.localProjectReconciliation?.done;
      },
      () => state.schedules.dispose(),
      async () => {
        await state.lody.cleanup();
      },
      async () => {
        await state.prPollerWorkspace?.dispose();
      },
      async () => {
        if (this.runtimes.get(state.workspace.id) === state)
          this.runtimes.delete(state.workspace.id);
        this.cleanupOwners.delete(state.workspace.id);
        this.prStatusPoller.unregisterWorkspace(state.workspace.id);
        state.cleanupFailure = undefined;
      },
    ]);
    const receipt = recover ? state.cleanupOwner.retry() : state.cleanupOwner.run();
    state.cleanupReceipt ??= receipt;
    void receipt.catch((cause) => {
      state.cleanupFailure = cause;
      (state.cleanupCauses ??= []).push(cause);
    });
    return receipt;
  }

  /** Independent retry retains the original failure and starts at the unresolved owner. */
  async retryWorkspaceCleanup(workspaceId: string): Promise<void> {
    const startup = this.startupCleanupOwners.get(workspaceId);
    if (startup) {
      await startup.retry();
      return;
    }
    const state = this.cleanupOwners.get(workspaceId);
    if (!state) return;
    if (!state.cleanupFailure) return state.cleanupReceipt;
    await this.cleanupWorkspaceRuntime(state, true);
  }

  private startRuntimeStateLoop(): void {
    if (this.runtimeStateTimer) {
      return;
    }
    this.refreshRuntimeState();
    const timer = setInterval(() => {
      this.refreshRuntimeState();
      if (this.stopped) return;
      for (const state of this.runtimes.values()) {
        if (
          workspaceSupports(
            { mode: state.workspace.contentMode === 'e2ee' ? 'protected' : 'plaintext' },
            'automations'
          ) &&
          !state.automations &&
          !state.automationsStart &&
          !state.cleanupOwner &&
          (state.automationsRetryAt ?? 0) <= Date.now()
        ) {
          void this.ensureAutomations(state).catch((cause) =>
            this.logger.warn('Automation storage still unavailable; retry retained', cause)
          );
        }
      }
    }, FLEET_RUNTIME_STATE_INTERVAL_MS);
    timer.unref?.();
    this.runtimeStateTimer = timer;
  }

  private stopRuntimeStateLoop(): void {
    if (!this.runtimeStateTimer) {
      return;
    }
    clearInterval(this.runtimeStateTimer);
    this.runtimeStateTimer = null;
  }

  /**
   * A transient Convex subscription error must not immediately tear down the
   * Streams data plane (detach + re-attach churn on every control-plane blip).
   * Schedule the detach after a grace window; a successful workspace-list
   * update cancels it.
   */
  private scheduleRemoteBridgeOffline(refused: boolean): void {
    this.remoteBridgeOfflineRefused ||= refused;
    if (this.stopped || this.remoteBridgeOfflineTimer) {
      return;
    }
    const timer = setTimeout(() => {
      this.remoteBridgeOfflineTimer = null;
      const offline = this.remoteBridgeOfflineRefused
        ? this.handleRemoteBridgeOffline()
        : this.handleRemoteBridgeOutage();
      void offline;
    }, FLEET_REMOTE_BRIDGE_OFFLINE_GRACE_MS);
    timer.unref?.();
    this.remoteBridgeOfflineTimer = timer;
  }

  private cancelScheduledRemoteBridgeOffline(): void {
    if (this.remoteBridgeOfflineTimer) {
      clearTimeout(this.remoteBridgeOfflineTimer);
      this.remoteBridgeOfflineTimer = null;
    }
    this.remoteBridgeOfflineRefused = false;
  }

  /** A failing workspace list says nothing about an encrypted workspace's access: it keeps
   * its token and verified ledger, and its own refresh observes any revocation. Each encrypted
   * runtime stays attached until nothing has confirmed its access for the authority limit. */
  private async handleRemoteBridgeOutage(): Promise<void> {
    this.remoteBridgeOutage = true;
    this.lastCachedWorkspaceSignature = null;
    await this.remoteBridge?.markPlaintextOffline(
      Array.from(this.runtimes.entries(), ([workspaceId, runtime]) => ({
        workspaceId,
        runtime: runtime.lody,
        encrypted: runtime.workspace.contentMode === 'e2ee',
      }))
    );
    this.refreshRuntimeState();
    await this.enforceEncryptedAuthorityLimit();
  }

  private endRemoteBridgeOutage(): void {
    this.remoteBridgeOutage = false;
    this.suspendedEncryptedWorkspaces.clear();
    if (this.encryptedAuthorityTimer) clearTimeout(this.encryptedAuthorityTimer);
    this.encryptedAuthorityTimer = null;
  }

  /** Suspends only the remote bridge. The E2EE owner and its local data stay, and its background
   * ledger read keeps running, so a successful read resumes the workspace. */
  private async enforceEncryptedAuthorityLimit(): Promise<void> {
    if (this.encryptedAuthorityTimer) clearTimeout(this.encryptedAuthorityTimer);
    this.encryptedAuthorityTimer = null;
    const remoteBridge = this.remoteBridge;
    if (!remoteBridge) return;
    const listConfirmedAt = (this.workspaceListConfirmedAt ??= this.authorityClock());
    let nextCheckMs = Number.POSITIVE_INFINITY;
    for (const [workspaceId, runtime] of this.runtimes) {
      if (!this.remoteBridgeOutage || this.stopped) return;
      if (
        runtime.workspace.contentMode !== 'e2ee' ||
        this.suspendedEncryptedWorkspaces.has(workspaceId)
      )
        continue;
      const workspaceConfirmedAt = this.encryptedAuthorityConfirmedAt.get(workspaceId);
      const confirmedAt =
        workspaceConfirmedAt && workspaceConfirmedAt.monotonic > listConfirmedAt.monotonic
          ? workspaceConfirmedAt
          : listConfirmedAt;
      const now = this.authorityClock();
      if (withinAuthorityLimit(confirmedAt, now, FLEET_ENCRYPTED_AUTHORITY_LIMIT_MS)) {
        nextCheckMs = Math.min(
          nextCheckMs,
          authorityTimeLeft(confirmedAt, now, FLEET_ENCRYPTED_AUTHORITY_LIMIT_MS)
        );
        continue;
      }
      this.logger.warn(`[fleet] Suspending encrypted workspace ${workspaceId}: access unconfirmed`);
      this.suspendedEncryptedWorkspaces.add(workspaceId);
      // A queued retry would apply the last list and reattach without a confirmation.
      this.clearReconcileRetry();
      this.lastCachedWorkspaceSignature = null;
      await remoteBridge.markWorkspaceOffline(workspaceId, runtime.lody);
      this.refreshRuntimeState();
    }
    if (!this.remoteBridgeOutage || this.stopped || nextCheckMs === Number.POSITIVE_INFINITY)
      return;
    const timer = setTimeout(() => {
      this.encryptedAuthorityTimer = null;
      void this.enforceEncryptedAuthorityLimit();
    }, nextCheckMs);
    timer.unref?.();
    this.encryptedAuthorityTimer = timer;
  }

  /** `startedAt` is taken before the read's network I/O, so slow reads cannot extend the limit. */
  private confirmEncryptedAuthority(workspaceId: string, startedAt: AuthorityStamp): void {
    if (this.stopped) return;
    this.encryptedAuthorityConfirmedAt.set(workspaceId, startedAt);
    if (!this.remoteBridgeOutage) return;
    if (this.suspendedEncryptedWorkspaces.delete(workspaceId))
      void this.remoteBridge?.resumeWorkspace(workspaceId);
    void this.enforceEncryptedAuthorityLimit();
  }

  private async handleRemoteBridgeOffline(): Promise<void> {
    this.cancelScheduledRemoteBridgeOffline();
    this.endRemoteBridgeOutage();
    this.lastCachedWorkspaceSignature = null;
    await this.remoteBridge?.markOffline(
      Array.from(this.runtimes.values(), (runtime) => runtime.lody)
    );
    this.refreshRuntimeState();
  }

  private refreshRuntimeState(): void {
    const desiredCount = [...this.desiredWorkspaces.keys()].filter(
      (id) =>
        !this.waitingForPairing.has(id) &&
        !this.modeConflictWorkspaceIds.has(id) &&
        !this.quarantinedWorkspaceIds.has(id) &&
        !this.failedStartWorkspaceIds.has(id)
    ).length;
    let connectedCount = 0;
    let reconnectingCount = 0;
    let totalActiveSessions = 0;
    let totalConnectedRooms = 0;
    const connectedWorkspaces: CliRuntimeWorkspace[] = [];
    for (const runtime of this.runtimes.values()) {
      if (runtime.lody.isControlPlaneReady()) {
        connectedCount += 1;
      } else if (runtime.lody.isControlPlaneRecovering()) {
        reconnectingCount += 1;
      }
      totalActiveSessions += runtime.lody.getActiveSessionCount();
      totalConnectedRooms += runtime.lody.getConnectedRoomCount();
      connectedWorkspaces.push({
        id: runtime.workspace.id,
        name: runtime.workspace.name,
        slug: runtime.workspace.slug,
        role: runtime.workspace.role,
        backendConnection: runtime.lody.isRemoteBridgeAttached()
          ? runtime.lody.isControlPlaneRecovering()
            ? 'reconnecting'
            : 'connected'
          : 'disconnected',
      });
    }
    connectedWorkspaces.sort(
      (left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id)
    );
    this.runtimeStateReporter.setActiveSessionCount(totalActiveSessions);
    this.runtimeStateReporter.setConnectedRoomCount(totalConnectedRooms);
    this.runtimeStateReporter.setConnectedWorkspaces(connectedWorkspaces);

    const hasWorkspaceRetry = this.retryTimers.size > 0 || this.startInFlight.size > 0;
    const nextConnectivity: CliRuntimeConnectivity =
      desiredCount === 0
        ? hasWorkspaceRetry
          ? 'reconnecting'
          : 'online'
        : connectedCount === desiredCount
          ? 'online'
          : reconnectingCount > 0 || hasWorkspaceRetry
            ? 'reconnecting'
            : 'offline';

    if (this.lastConnectivity !== nextConnectivity) {
      this.lastConnectivity = nextConnectivity;
      this.runtimeStateReporter.setConnectivity(nextConnectivity);
    }

    if (hasWorkspaceRetry && !this.hasWorkspaceRetryIssue) {
      this.hasWorkspaceRetryIssue = true;
      this.runtimeStateReporter.upsertIssue({
        code: 'workspace_runtime_retrying',
        severity: 'warning',
        recoverable: true,
        message: 'Workspace runtime is retrying in background.',
      });
    } else if (!hasWorkspaceRetry && this.hasWorkspaceRetryIssue) {
      this.hasWorkspaceRetryIssue = false;
      this.runtimeStateReporter.clearIssue('workspace_runtime_retrying');
    }

    if (nextConnectivity === 'offline') {
      if (!this.hasControlOfflineIssue) {
        this.hasControlOfflineIssue = true;
        this.runtimeStateReporter.upsertIssue({
          code: 'control_offline',
          severity: 'error',
          recoverable: true,
          message: 'Control connection is offline.',
        });
      }
    } else if (this.hasControlOfflineIssue) {
      this.hasControlOfflineIssue = false;
      this.runtimeStateReporter.clearIssue('control_offline');
    }

    if (nextConnectivity === 'reconnecting') {
      if (!this.hasControlReconnectingIssue) {
        this.hasControlReconnectingIssue = true;
        this.runtimeStateReporter.upsertIssue({
          code: 'control_reconnecting',
          severity: 'warning',
          recoverable: true,
          message: 'Control connection is reconnecting.',
        });
      }
    } else if (this.hasControlReconnectingIssue) {
      this.hasControlReconnectingIssue = false;
      this.runtimeStateReporter.clearIssue('control_reconnecting');
    }
  }

  private async dispatchLocalSessionControl(
    message: LocalSessionControlRequest,
    options: { onResponse?: (response: LocalSessionControlResponse) => void } = {}
  ): Promise<LocalSessionControlResponse[]> {
    if (message.type === 'machine/dsh-providers') {
      const providers = new Map<string, { id: string; name: string }>();
      for (const runtime of this.runtimes.values()) {
        const configs = await listMergedAgentConfigs(
          runtime.lody.documentManager.repo,
          runtime.workspace.id as WorkspaceId,
          [this.machineId]
        );
        for (const config of configs) {
          if (
            config.machineId === this.machineId &&
            config.cliType === 'builtin' &&
            config.agentType === 'deepseek'
          ) {
            providers.set(config.id, { id: config.id, name: config.name });
          }
        }
      }
      const response = {
        type: 'machine/dsh-providers_response' as const,
        providers: [...providers.values()].sort(
          (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)
        ),
      };
      options.onResponse?.(response);
      return [response];
    }

    // Image and file uploads (from the in-session MCP server) may omit the
    // workspaceId; resolve it by finding the single active runtime that holds
    // the session doc. Both share the same resolution + ambiguity handling.
    if (
      (message.type === 'session/image-upload' ||
        message.type === 'session/file-upload' ||
        message.type === 'session/file-send-local') &&
      !message.workspaceId
    ) {
      const responseType =
        message.type === 'session/image-upload'
          ? 'session/image-upload_response'
          : message.type === 'session/file-upload'
            ? 'session/file-upload_response'
            : 'session/file-send-local_response';
      const roomId = getSessionRoomId(message.sessionId);
      const matches: WorkspaceRuntimeState[] = [];

      for (const runtime of this.runtimes.values()) {
        const meta = await runtime.lody.documentManager.repo.getDocMeta(roomId);
        if (meta?.meta && !isLoroRepoDocDeleted(meta)) {
          matches.push(runtime);
        }
      }

      if (matches.length === 0) {
        const response = {
          type: responseType,
          sessionId: message.sessionId,
          success: false,
          error: 'session_not_found',
          message: `Session not found: ${message.sessionId}`,
        } as LocalSessionControlResponse;
        options.onResponse?.(response);
        return [response];
      }

      if (matches.length > 1) {
        const response = {
          type: responseType,
          sessionId: message.sessionId,
          success: false,
          error: 'session_ambiguous',
          message: `Session ${message.sessionId} exists in multiple active workspace runtimes`,
        } as LocalSessionControlResponse;
        options.onResponse?.(response);
        return [response];
      }

      return await matches[0]!.lody.dispatchLocalControl(
        {
          ...message,
          workspaceId: matches[0]!.workspace.id as WorkspaceId,
        },
        options
      );
    }

    const workspaceId = message.workspaceId;
    if (!workspaceId) {
      throw new Error('workspace_runtime_unavailable:missing_workspace_id');
    }

    const pendingStart = this.startInFlight.get(workspaceId);
    if (pendingStart) {
      await pendingStart;
    }

    const runtime = this.runtimes.get(workspaceId);
    if (!runtime) {
      throw new Error(`workspace_runtime_unavailable:${workspaceId}`);
    }

    if (message.type === 'session/bot-diagnostics') {
      const storeDiag = runtime.lody.readBotStoreDiagnostics(message.sessionId);
      const ledger = runtime.automations?.ledger;
      const rawWaits = ledger ? ledger.waits(undefined, message.sessionId, 24) : [];
      const waits = rawWaits.map((wait) => {
        const receipt = wait.invocationId && ledger ? ledger.receipt(wait.invocationId) : undefined;
        return {
          id: wait.id,
          ...(wait.reason ? { reason: wait.reason } : {}),
          ...(wait.program ? { program: wait.program.slice(0, 4096) } : {}),
          state: wait.state,
          checks: wait.checks,
          consecutiveErrors: wait.consecutiveErrors,
          ...(wait.lastError ? { lastError: wait.lastError } : {}),
          nextCheckAt: wait.nextCheckAt,
          ...(wait.expiresAt !== undefined ? { expiresAt: wait.expiresAt } : {}),
          ...(wait.reads ? { reads: wait.reads } : {}),
          ...(receipt
            ? {
                continuation: {
                  state: receipt.state,
                  ...(receipt.reason ? { reason: receipt.reason } : {}),
                },
              }
            : {}),
        };
      });
      const response: LocalSessionControlResponse = {
        type: 'session/bot-diagnostics_response',
        sessionId: message.sessionId,
        observedAt: Date.now(),
        cursors: storeDiag.cursors,
        ...(storeDiag.lastTurnDelta ? { lastTurnDelta: storeDiag.lastTurnDelta } : {}),
        operations: storeDiag.operations,
        waits,
      };
      options.onResponse?.(response);
      return [response];
    }

    if (message.type === 'session/bot-triggers') {
      const response: LocalSessionControlResponse =
        message.machineId !== this.machineId
          ? {
              type: 'session/bot-triggers_response',
              sessionId: message.sessionId,
              ok: false,
              error: 'Bot is hosted on another machine',
            }
          : await dispatchBotTriggersAction(
              runtime.botTriggers,
              { sessionId: message.sessionId, action: message.action },
              { actorUserId: this.userId }
            );
      options.onResponse?.(response);
      return [response];
    }

    if (message.type === 'session/bot-inbox') {
      const response: LocalSessionControlResponse = runtime.botInbox
        ? await runtime.botInbox.handleAction(message.sessionId, message.action)
        : {
            type: 'session/bot-inbox_response',
            sessionId: message.sessionId,
            ok: false,
            error: 'Bot inbox service unavailable',
          };
      options.onResponse?.(response);
      return [response];
    }

    if (message.type === 'session/bot-question') {
      const response: LocalSessionControlResponse = runtime.botQuestion
        ? await runtime.botQuestion.handleAction(message.sessionId, message.action)
        : {
            type: 'session/bot-question_response',
            sessionId: message.sessionId,
            ok: false,
            error: 'Bot question service unavailable',
          };
      options.onResponse?.(response);
      return [response];
    }

    return await runtime.lody.dispatchLocalControl(message, options);
  }

  private async dispatchLocalMachineRpc(
    message: import('@lody/shared').LocalMachineRpcRequestValidated,
    signal?: AbortSignal
  ): Promise<import('@lody/shared').LocalMachineRpcResponse> {
    const pendingStart = this.startInFlight.get(message.workspaceId);
    if (pendingStart) {
      await pendingStart;
    }

    const runtime = this.runtimes.get(message.workspaceId);
    if (!runtime) {
      return { ok: false, error: `workspace_runtime_unavailable:${message.workspaceId}` };
    }

    return await runtime.lody.dispatchLocalMachineRpc(message, signal);
  }

  private async dispatchLocalMachineRpcProxy(
    message: import('@lody/shared').LocalMachineRpcProxyRequestValidated,
    signal?: AbortSignal
  ): Promise<import('@lody/shared').LocalMachineRpcResponse> {
    if (message.requesterUserId !== this.userId || message.requesterMachineId !== this.machineId) {
      return {
        ok: false,
        code: 'daemon_identity_mismatch',
        error: 'Daemon identity mismatch',
      };
    }

    const isLocalTarget = message.request.machineId === this.machineId;
    if (message.verifiedSessionControl) {
      const runtime = this.runtimes.get(message.request.workspaceId);
      const access = this.readWorkspaceAccess(message.request.workspaceId);
      if (
        this.localPlatform ||
        isLocalTarget ||
        !runtime ||
        runtime.workspace.contentMode === 'e2ee' ||
        access.status !== 'authorized' ||
        access.workspace.contentMode === 'e2ee' ||
        signal?.aborted
      )
        return { ok: false, error: 'session_control_denied' };
      try {
        return await sendDesktopSessionControl(
          {
            token: this.cliToken,
            userId: this.userId,
            userName: '',
            userEmail: '',
            machineId: this.machineId,
            machineName: this.machineName,
          },
          runtime.lody.documentManager,
          message.request
        );
      } catch {
        return { ok: false, error: 'session_control_unconfirmed' };
      }
    }
    if (isLocalTarget) {
      const pendingStart = this.startInFlight.get(message.request.workspaceId);
      if (pendingStart) {
        await pendingStart;
      }
    }

    const runtime = this.runtimes.get(message.request.workspaceId);
    if (!runtime) {
      return {
        ok: false,
        code: 'workspace_runtime_unavailable',
        error: `workspace_runtime_unavailable:${message.request.workspaceId}`,
      };
    }

    if (message.deadlineAtMs !== undefined && getServerNow() >= message.deadlineAtMs) {
      return {
        ok: false,
        code: 'timeout',
        error: 'RPC deadline expired before dispatch',
      };
    }

    if (isLocalTarget) {
      return await runtime.lody.dispatchLocalMachineRpc(message.request, signal);
    }

    return await runtime.lody.dispatchRemoteMachineRpcProxy(
      message.request,
      signal,
      message.deadlineAtMs
    );
  }

  // Resolves the push-based data-plane engine for a workspace the CLI socket
  // server can route a client connection to. Returns null when no runtime is
  // running yet (the client receives a retryable error).
  private getWorkspaceLoroDataPlaneServer(
    workspaceId: string
  ): LocalLoroDataPlaneServerLegacy | null {
    const runtime = this.runtimes.get(workspaceId);
    if (!runtime) {
      return null;
    }
    return runtime.lody.documentManager.getLocalLoroDataPlaneServer();
  }

  private async lookupTerminalSessionMeta(
    runtime: WorkspaceRuntimeState,
    sessionId: SessionId
  ): Promise<TerminalSessionMetaLookup> {
    const record = await runtime.lody.documentManager.repo.getDocMeta(getSessionRoomId(sessionId));
    if (!record?.meta) {
      return { type: 'missing' };
    }
    if (isLoroRepoDocDeleted(record)) {
      return { type: 'deleted' };
    }
    return { type: 'found', meta: record.meta as SessionMeta };
  }

  private async assertTerminalSessionAllowed(sessionId: SessionId): Promise<void> {
    for (const runtime of this.runtimes.values()) {
      const lookup = await this.lookupTerminalSessionMeta(runtime, sessionId);
      if (lookup.type === 'missing') {
        continue;
      }
      if (lookup.type === 'deleted') {
        throw new Error(`session_deleted:${sessionId}`);
      }
      if (lookup.meta.isArchived) {
        throw new Error(`session_archived:${sessionId}`);
      }
      if (lookup.meta.machineId !== this.machineId) {
        throw new Error(`session_machine_mismatch:${sessionId}:${lookup.meta.machineId}`);
      }
      return;
    }
  }

  private async resolveActiveTerminalSessionWorkdir(sessionId: SessionId): Promise<string | null> {
    const matches: string[] = [];
    for (const runtime of this.runtimes.values()) {
      const workdir = await runtime.lody.resolveSessionWorkdir(sessionId);
      if (workdir) {
        matches.push(workdir);
      }
    }

    if (matches.length > 1) {
      throw new Error(`session_ambiguous:${sessionId}`);
    }
    return matches[0] ?? null;
  }

  private async resolveTerminalSessionWorkdirFromMetadata(sessionId: SessionId): Promise<string> {
    const matches: string[] = [];
    const errors: Error[] = [];

    for (const runtime of this.runtimes.values()) {
      try {
        const workdir = await resolveTerminalWorkdirFromMetadata({
          sessionId,
          machineId: this.machineId,
          lookupSessionMeta: async (targetSessionId) =>
            await this.lookupTerminalSessionMeta(runtime, targetSessionId),
          resolveLocalProjectRootPath: async (localProjectId) =>
            await resolveWorkspaceLocalProjectRootPath(
              runtime.lody.documentManager.repo,
              runtime.workspace.id as WorkspaceId,
              this.machineId,
              localProjectId
            ),
        });
        matches.push(workdir);
      } catch (error) {
        const message = formatErrorMessage(error);
        if (message.startsWith('session_not_found:')) {
          continue;
        }
        errors.push(error instanceof Error ? error : new Error(message));
      }
    }

    if (matches.length > 1) {
      throw new Error(`session_ambiguous:${sessionId}`);
    }
    if (matches.length === 1) {
      return matches[0]!;
    }
    if (errors[0]) {
      throw errors[0];
    }
    throw new Error(`session_not_found:${sessionId}`);
  }

  private async resolveTerminalSessionWorkdir(sessionId: SessionId): Promise<string> {
    await this.assertTerminalSessionAllowed(sessionId);
    const activeWorkdir = await this.resolveActiveTerminalSessionWorkdir(sessionId);
    if (activeWorkdir) {
      return activeWorkdir;
    }
    return await this.resolveTerminalSessionWorkdirFromMetadata(sessionId);
  }

  private toProjectControlError(
    type: LocalProjectControlRequest['type'],
    error: LocalProjectControlErrorCode,
    message: string,
    data?: unknown
  ): LocalProjectControlResponse {
    return {
      ok: false,
      type,
      error,
      message,
      ...(typeof data === 'undefined' ? {} : { data }),
    };
  }

  private mapProjectExecutionError(
    type: LocalProjectControlRequest['type'],
    error: unknown
  ): LocalProjectControlResponse {
    const message = formatErrorMessage(error);
    const normalized = message.toLowerCase();

    if (
      normalized.includes('local project path not found') ||
      normalized.includes('local project not found')
    ) {
      return this.toProjectControlError(type, 'local_project_not_found', message);
    }
    if (normalized.includes('project path') || normalized.includes('directory')) {
      return this.toProjectControlError(type, 'path_invalid', message);
    }
    if (normalized.includes('workspace_runtime_unavailable')) {
      return this.toProjectControlError(
        type,
        'workspace_not_found',
        'Local workspace runtime is unavailable. Wait for the local CLI to finish starting, or restart it.'
      );
    }
    return this.toProjectControlError(type, 'execution_failed', message);
  }

  private listWorkspaceCandidates(): Array<{ id: string; slug: string | null; name: string }> {
    return Array.from(this.runtimes.values()).map((runtime) => ({
      id: runtime.workspace.id,
      slug: runtime.workspace.slug,
      name: runtime.workspace.name,
    }));
  }

  private async resolveTargetWorkspaceRuntimes(
    selector: string | undefined,
    allWorkspaces: boolean | undefined
  ): Promise<
    | { ok: true; runtimes: WorkspaceRuntimeState[] }
    | {
        ok: false;
        error: LocalProjectControlResponse;
      }
  > {
    if (allWorkspaces) {
      const runtimes = Array.from(this.runtimes.values());
      if (runtimes.length === 0) {
        return {
          ok: false,
          error: this.toProjectControlError(
            'local-project/add',
            'workspace_not_found',
            'No active workspace runtime is available'
          ),
        };
      }
      return { ok: true, runtimes };
    }

    const trimmedSelector = selector?.trim();
    if (trimmedSelector) {
      const matches = findWorkspacesBySelector(
        Array.from(this.desiredWorkspaces.values()),
        trimmedSelector
      );
      if (matches.length === 0) {
        return {
          ok: false,
          error: this.toProjectControlError(
            'local-project/add',
            'workspace_not_found',
            `Workspace not found: ${trimmedSelector}`
          ),
        };
      }
      if (matches.length > 1) {
        return {
          ok: false,
          error: this.toProjectControlError(
            'local-project/add',
            'workspace_not_found',
            `Workspace selector is ambiguous: ${trimmedSelector}. Matches: ${matches.map(formatWorkspaceCandidate).join(', ')}. Use a workspace id or slug instead.`
          ),
        };
      }

      const targetWorkspace = matches[0]!;

      const pending = this.startInFlight.get(targetWorkspace.id);
      if (pending) {
        await pending;
      }

      const runtime = this.runtimes.get(targetWorkspace.id);
      if (!runtime) {
        return {
          ok: false,
          error: this.toProjectControlError(
            'local-project/add',
            'workspace_not_found',
            `Workspace runtime is unavailable: ${targetWorkspace.id}`
          ),
        };
      }
      return { ok: true, runtimes: [runtime] };
    }

    const runtimes = Array.from(this.runtimes.values());
    if (runtimes.length === 1) {
      return { ok: true, runtimes };
    }
    if (runtimes.length === 0) {
      return {
        ok: false,
        error: this.toProjectControlError(
          'local-project/add',
          'workspace_not_found',
          'No active workspace runtime is available'
        ),
      };
    }

    return {
      ok: false,
      error: this.toProjectControlError(
        'local-project/add',
        'workspace_required',
        'Multiple workspaces are active; specify --workspace or --all-workspaces',
        { candidates: this.listWorkspaceCandidates() }
      ),
    };
  }

  private async upsertProjectMetaInWorkspace(
    runtime: WorkspaceRuntimeState,
    entry: { localProjectId: LocalProjectId; name: string; rootPath: string },
    requestedName?: string
  ): Promise<{ name: string }> {
    const repo = runtime.lody.documentManager.repo;
    const workspaceId = runtime.workspace.id as WorkspaceId;
    const existing = await readMachineLocalProjects(repo, workspaceId, this.machineId);
    const previous = existing[entry.localProjectId];
    const nowMs = getServerNow();

    return await upsertMachineLocalProject(
      repo,
      workspaceId,
      this.machineId,
      {
        ...(previous ?? {}),
        id: entry.localProjectId,
        name: previous?.name ?? entry.name,
        rootPath: entry.rootPath,
        createdAtMs: previous?.createdAtMs ?? nowMs,
        lastOpenedAtMs: nowMs,
      },
      nowMs,
      {
        sync: runtime.lody.documentManager,
        reason: 'local-project-add',
        refreshGitHubRemote: true,
        standaloneVisible: true,
        name: requestedName,
      }
    );
  }

  private async removeProjectMetaInWorkspace(
    runtime: WorkspaceRuntimeState,
    localProjectId: LocalProjectId
  ): Promise<void> {
    await removeMachineLocalProject(
      runtime.lody.documentManager.repo,
      runtime.workspace.id as WorkspaceId,
      this.machineId,
      localProjectId,
      undefined,
      { sync: runtime.lody.documentManager, reason: 'local-project-delete' }
    );
  }

  private async listProjectsByWorkspace(): Promise<
    Array<{
      workspaceId: WorkspaceId;
      workspaceName: string;
      projects: Array<{ localProjectId: LocalProjectId; name: string; rootPath: string }>;
    }>
  > {
    const groups: Array<{
      workspaceId: WorkspaceId;
      workspaceName: string;
      projects: Array<{ localProjectId: LocalProjectId; name: string; rootPath: string }>;
    }> = [];

    for (const runtime of this.runtimes.values()) {
      const existing = await readMachineLocalProjects(
        runtime.lody.documentManager.repo,
        runtime.workspace.id as WorkspaceId,
        this.machineId
      );

      const projects: Array<{ localProjectId: LocalProjectId; name: string; rootPath: string }> =
        [];
      for (const localProjectMeta of Object.values(existing)) {
        if (!localProjectMeta) {
          continue;
        }
        const rootPath = localProjectMeta.rootPath?.trim();
        if (!rootPath) continue;

        projects.push({
          localProjectId: localProjectMeta.id,
          name: localProjectMeta.name,
          rootPath,
        });
      }

      projects.sort((a, b) => {
        const nameCompare = a.name.localeCompare(b.name);
        if (nameCompare !== 0) {
          return nameCompare;
        }
        return a.rootPath.localeCompare(b.rootPath);
      });

      if (projects.length === 0) {
        continue;
      }

      groups.push({
        workspaceId: runtime.workspace.id as WorkspaceId,
        workspaceName: runtime.workspace.name,
        projects,
      });
    }

    groups.sort((a, b) => a.workspaceName.localeCompare(b.workspaceName));
    return groups;
  }

  private async isLocalProjectReferencedByAnyWorkspace(
    localProjectId: LocalProjectId
  ): Promise<boolean> {
    const workspaces = await this.listProjectsByWorkspace();
    return workspaces.some((workspace) =>
      workspace.projects.some((project) => project.localProjectId === localProjectId)
    );
  }

  private async cleanupLocalProjectWorktreeSetupIfUnreferenced(
    localProjectId: LocalProjectId
  ): Promise<void> {
    if (await this.isLocalProjectReferencedByAnyWorkspace(localProjectId)) {
      return;
    }
    await deleteLocalProjectWorktreeSetup(localProjectId);
  }

  private async listRegisteredLocalProjectRootPaths(
    workspaceId?: WorkspaceId
  ): Promise<Record<LocalProjectId, string>> {
    const rootPaths: Record<LocalProjectId, string> = {};
    const workspaces = await this.listProjectsByWorkspace();
    for (const workspace of workspaces) {
      if (workspaceId && workspace.workspaceId !== workspaceId) {
        continue;
      }
      for (const project of workspace.projects) {
        rootPaths[project.localProjectId] = project.rootPath;
      }
    }
    return rootPaths;
  }

  private async resetLocalE2eeIdentity(
    message: LocalE2eeResetRequest
  ): Promise<LocalE2eeResetResponse> {
    // A row held back by a contradicting binding is not desired, but an explicit
    // reset is its local exit: take it from the complete last list.
    const conflicted = this.modeConflictWorkspaceIds.has(message.workspaceId);
    const workspace =
      this.desiredWorkspaces.get(message.workspaceId) ??
      (conflicted
        ? this.lastValidWorkspaceListResult?.workspaces.find(
            (candidate) => candidate.id === message.workspaceId
          )
        : undefined);
    if (
      this.stopped ||
      this.localPlatform ||
      message.accountId !== this.userId ||
      message.machineId !== this.machineId ||
      !workspace ||
      (workspace.contentMode !== 'e2ee' && !conflicted)
    )
      throw new Error('e2ee_account_unavailable');
    if (this.e2eeResets.has(workspace.id)) throw new Error('e2ee_identity_busy');
    const completion = (async () => {
      const { resetCliE2eeIdentity, completedCliE2eeIdentityReset } =
        await import('./e2ee/reset-identity');
      const previous = await Effect.runPromise(completedCliE2eeIdentityReset(message));
      if (previous)
        return { ok: true as const, resetId: message.resetId, archive: previous.archive };
      await this.e2eeActivationInFlight.get(workspace.id)?.completion.catch(() => undefined);
      await this.startInFlight.get(workspace.id);
      const timer = this.retryTimers.get(workspace.id);
      if (timer) {
        clearTimeout(timer);
        this.retryTimers.delete(workspace.id);
      }
      if (this.runtimes.has(workspace.id)) await this.stopWorkspace(workspace.id);
      if (this.cleanupOwners.has(workspace.id) || this.startupCleanupOwners.has(workspace.id))
        await this.retryWorkspaceCleanup(workspace.id);
      const archive = await Effect.runPromise(
        Effect.scoped(resetCliE2eeIdentity({ ...message, now: Date.now() }))
      );
      this.waitingForPairing.add(workspace.id);
      this.refreshRuntimeState();
      // Re-screen the last list once: the archived binding no longer contradicts it.
      // Never a second reset or start: the workspace stays parked for pairing.
      if (conflicted && this.lastValidWorkspaceListResult)
        await this.applyRemoteWorkspaceList(this.lastValidWorkspaceListResult).catch(
          (error: unknown) => {
            this.logger.warn(
              `[fleet] Workspace list replay after identity reset failed: ${formatErrorMessage(error)}`
            );
            this.scheduleReconcileRetry();
          }
        );
      return { ok: true as const, resetId: message.resetId, archive };
    })().finally(() => this.e2eeResets.delete(workspace.id));
    this.e2eeResets.set(workspace.id, completion);
    return completion;
  }

  private async dispatchLocalE2eePairing(
    message: LocalE2eePairingRequestV2
  ): Promise<LocalE2eePrepareReplyV2 | LocalE2eeActivateResponse> {
    if (
      this.stopped ||
      this.localPlatform ||
      message.accountId !== this.userId ||
      !this.cloudPort.e2ee
    )
      throw new Error('e2ee_account_unavailable');
    if (this.e2eeResets.has(message.workspaceId)) throw new Error('e2ee_identity_busy');
    const e2eeCloud = this.cloudPort.e2ee;
    const bound = (candidate: WorkspaceListItem | undefined) =>
      candidate?.contentMode === 'e2ee' && candidate.genesisHash === message.genesisHash;
    if (!bound(this.desiredWorkspaces.get(message.workspaceId))) {
      // A daemon started after this workspace was created has not cached it yet.
      // Only the authoritative list may refuse it; a cached match stays offline-capable.
      await this.firstRemoteWorkspaceListSettled;
      if (this.stopped) throw new Error('e2ee_account_unavailable');
      if (this.e2eeResets.has(message.workspaceId)) throw new Error('e2ee_identity_busy');
    }
    const workspace = this.desiredWorkspaces.get(message.workspaceId);
    if (
      !workspace ||
      workspace.contentMode !== 'e2ee' ||
      workspace.genesisHash !== message.genesisHash
    )
      throw new Error('e2ee_binding_conflict');
    const {
      activateAndPromoteCliE2eeWorkspaceLegacy,
      prepareCliE2eeMachineLegacy,
      validateCliE2eePairingIntentLegacy,
    } = await import('./e2ee/workspace-legacy');
    if (this.e2eeResets.has(message.workspaceId)) throw new Error('e2ee_identity_busy');
    if (message.type === 'prepare') {
      // A machine revoked while its agent was stopped never received a revocation
      // receipt; only this exact credential check lets it offer a fresh identity.
      const material = await prepareCliE2eeMachineLegacy({ ...message, cloud: e2eeCloud });
      if ('superseded' in material)
        return {
          ok: true,
          type: 'prepare-superseded',
          machineId: this.machineId,
          pairingSessionId: material.pairingSessionId,
        };
      return { ok: true, type: 'prepare', machineId: this.machineId, ...material };
    }
    const captured = {
      accountId: this.userId,
      machineId: this.machineId,
      workspaceId: workspace.id,
      genesisHash: message.genesisHash,
      pairingSessionId: message.pairingSessionId,
      approverDeviceId: message.approverDeviceId,
      approverSigningPublicKey: message.approverSigningPublicKey,
      deviceId: message.machineDeviceId,
      checkpointPosition: message.checkpointPosition,
      checkpointHash: message.checkpointHash,
    };
    const intent = JSON.stringify(captured);
    let flight = this.e2eeActivationInFlight.get(workspace.id);
    if (flight && flight.intent !== intent) throw new Error('e2ee_binding_conflict');
    if (!flight) {
      const completion = (async () => {
        await validateCliE2eePairingIntentLegacy(captured);
        await this.startInFlight.get(workspace.id);
        if (this.cleanupOwners.has(workspace.id) || this.startupCleanupOwners.has(workspace.id))
          await this.retryWorkspaceCleanup(workspace.id);
        const running = this.runtimes.get(workspace.id);
        if (running && (await running.lody.confirmEncryptedWorkspacePairing(captured))) return;
        if (running) await this.stopWorkspace(workspace.id);
        const promoted = await activateAndPromoteCliE2eeWorkspaceLegacy({
          machineId: captured.machineId,
          accountId: captured.accountId,
          workspaceId: captured.workspaceId,
          genesisHash: captured.genesisHash,
          expectedDeviceId: captured.deviceId,
          pairingSessionId: captured.pairingSessionId,
          approverDeviceId: captured.approverDeviceId,
          approverSigningPublicKey: captured.approverSigningPublicKey,
          checkpointPosition: captured.checkpointPosition,
          checkpointHash: captured.checkpointHash,
          cloud: e2eeCloud,
          onUnavailable: () => this.logger.debug('e2ee_background_unavailable'),
        });
        this.waitingForPairing.delete(workspace.id);
        this.quarantinedWorkspaceIds.delete(workspace.id);
        this.failedStartWorkspaceIds.delete(workspace.id);
        this.startRetryDelayMs.delete(workspace.id);
        // Activation verified admission and installed the current key; the runtime start
        // (Loro rooms, machine runtime) is not part of the pairing answer. startWorkspace
        // registers its startInFlight synchronously, so session requests, reset and
        // shutdown still await it; it owns the promoted owner, failure reporting and retry.
        if (this.canAdoptPromotedWorkspace(workspace.id)) {
          void this.startWorkspace(workspace, { encryptedWorkspace: promoted });
          return;
        }
        // Never hold the owner across a wait that reset cannot observe: release it
        // inside this flight, then start cold.
        await promoted.close().catch((cause: unknown) => {
          this.logger.warn(
            `[fleet] Closing an unused encrypted owner failed: ${formatErrorMessage(cause)}`
          );
        });
        void this.startWorkspace(workspace);
      })().finally(() => {
        this.e2eeActivationInFlight.delete(workspace.id);
      });
      flight = { intent, completion };
      this.e2eeActivationInFlight.set(workspace.id, flight);
    }
    await flight.completion;
    return { ok: true, type: 'activate' };
  }

  private async resolveWorkspaceRuntime(workspaceId: WorkspaceId): Promise<WorkspaceRuntimeState> {
    const pendingStart = this.startInFlight.get(workspaceId);
    if (pendingStart) {
      await pendingStart;
    }

    const runtime = this.runtimes.get(workspaceId);
    if (!runtime) {
      throw new Error(`workspace_runtime_unavailable:${workspaceId}`);
    }
    return runtime;
  }

  private async resolveWorkspaceProjectRootPath(
    runtime: WorkspaceRuntimeState,
    localProjectId: LocalProjectId
  ): Promise<string> {
    const rootPath = await resolveWorkspaceLocalProjectRootPathWithRetry(
      runtime.lody.documentManager.repo,
      runtime.workspace.id as WorkspaceId,
      this.machineId,
      localProjectId,
      {
        requestSync: () =>
          runtime.lody.documentManager.syncMachineFlockDoc(this.machineId, {
            reason: 'local-project-control-resolve',
            timeoutMs: readLocalProjectRootResolveSyncTimeoutMs(),
          }),
      }
    );
    if (!rootPath) {
      throw new Error(`Local project not found in workspace: ${localProjectId}`);
    }
    return rootPath;
  }

  private async dispatchLocalProjectControl(
    message: LocalProjectControlRequest
  ): Promise<LocalProjectControlResponse> {
    const requestType = message.type;
    if (message.machineId !== this.machineId) {
      return this.toProjectControlError(
        requestType,
        'machine_mismatch',
        `Machine mismatch: expected ${this.machineId}`
      );
    }

    try {
      if (message.type === 'local-project/list-roots') {
        return {
          ok: true,
          type: 'local-project/list-roots',
          result: await this.localProjectControlService.listBrowseRoots(),
        };
      }

      if (message.type === 'local-project/browse-dir') {
        return {
          ok: true,
          type: 'local-project/browse-dir',
          result: await this.localProjectControlService.browseDirectory({
            absolutePath: message.absolutePath,
            showHidden: message.showHidden,
            limit: message.limit,
            cursor: message.cursor,
            registeredProjects: await this.listRegisteredLocalProjectRootPaths(message.workspaceId),
          }),
        };
      }

      if (message.type === 'local-project/create-directory') {
        try {
          await this.resolveWorkspaceRuntime(message.workspaceId);
        } catch {
          return this.toProjectControlError(
            requestType,
            'workspace_not_found',
            'Workspace runtime is unavailable.'
          );
        }
        try {
          return {
            ok: true,
            type: message.type,
            result: await this.localProjectControlService.createDirectory(
              message.parentPath,
              message.name
            ),
          };
        } catch (error) {
          if (error instanceof LocalProjectCreateDirectoryError) {
            return this.toProjectControlError(requestType, error.code, error.message);
          }
          throw error;
        }
      }

      if (message.type === 'local-project/prepare-add') {
        const runtime = await this.resolveWorkspaceRuntime(message.workspaceId);
        const preparedProject = this.localProjectControlService.prepareProject(message.rootPath);
        const existingProject = await resolveWorkspaceLocalProjectWithSyncOnMiss(
          runtime.lody.documentManager.repo,
          message.workspaceId,
          this.machineId,
          preparedProject.localProjectId,
          {
            requestSync: () =>
              runtime.lody.documentManager.syncMachineFlockDoc(this.machineId, {
                reason: 'local-project-prepare-add-resolve',
                timeoutMs: readTimeoutEnv('LODY_LOCAL_PROJECT_RESOLVE_SYNC_TIMEOUT_MS', 1_500),
              }),
          }
        );
        return {
          ok: true,
          type: 'local-project/prepare-add',
          result: {
            localProjectId: preparedProject.localProjectId,
            name: existingProject?.name ?? preparedProject.name,
            rootPath: existingProject?.rootPath ?? preparedProject.rootPath,
            alreadyRegistered: existingProject !== null,
            ...(message.inspect
              ? {
                  inspection: await worktreeGitLegacy.probeLocalProjectMember(
                    preparedProject.rootPath
                  ),
                }
              : {}),
          },
        };
      }

      if (message.type === 'local-project/add') {
        const workspaceResolution = await this.resolveTargetWorkspaceRuntimes(
          message.workspace,
          message.allWorkspaces
        );
        if (!workspaceResolution.ok) {
          return workspaceResolution.error;
        }

        const addedProject = this.localProjectControlService.prepareProject(message.rootPath);
        let name: string | undefined;
        for (const runtime of workspaceResolution.runtimes) {
          const stored = await this.upsertProjectMetaInWorkspace(
            runtime,
            {
              localProjectId: addedProject.localProjectId,
              name: addedProject.name,
              rootPath: addedProject.rootPath,
            },
            message.name
          );
          name ??= stored.name;
        }

        return {
          ok: true,
          type: 'local-project/add',
          result: {
            localProjectId: addedProject.localProjectId,
            name: name ?? addedProject.name,
            rootPath: addedProject.rootPath,
            workspaceIds: workspaceResolution.runtimes.map(
              (runtime) => runtime.workspace.id as WorkspaceId
            ),
          },
        };
      }

      if (message.type === 'local-project/delete') {
        const runtime = await this.resolveWorkspaceRuntime(message.workspaceId);
        const existingProject = await resolveWorkspaceLocalProject(
          runtime.lody.documentManager.repo,
          runtime.workspace.id as WorkspaceId,
          this.machineId,
          message.localProjectId
        );
        if (!existingProject) {
          throw new Error(`Local project not found in workspace: ${message.localProjectId}`);
        }
        await this.removeProjectMetaInWorkspace(runtime, message.localProjectId);
        await this.cleanupLocalProjectWorktreeSetupIfUnreferenced(message.localProjectId);

        return {
          ok: true,
          type: 'local-project/delete',
          result: {
            localProjectId: message.localProjectId,
            name: existingProject.name,
            rootPath: existingProject.rootPath,
            workspaceIds: [message.workspaceId],
          },
        };
      }

      if (message.type === 'local-project/rename') {
        const runtime = await this.resolveWorkspaceRuntime(message.workspaceId);
        const renamed = await renameMachineLocalProject(
          runtime.lody.documentManager.repo,
          runtime.workspace.id as WorkspaceId,
          this.machineId,
          message.localProjectId,
          message.name,
          runtime.lody.documentManager
        );
        if (!renamed) {
          throw new Error(`Local project not found in workspace: ${message.localProjectId}`);
        }
        return {
          ok: true,
          type: 'local-project/rename',
          result: {
            localProjectId: message.localProjectId,
            name: renamed.name,
            rootPath: renamed.rootPath,
            workspaceIds: [message.workspaceId],
          },
        };
      }

      if (message.type === 'local-project/removal-preflight') {
        const runtime = await this.resolveWorkspaceRuntime(message.workspaceId);
        const rootPath = await this.resolveWorkspaceProjectRootPath(
          runtime,
          message.localProjectId
        );
        const sessions = (await listAliveSessionMetas(runtime.lody.documentManager)).map(
          ({ meta }) => meta
        );
        return {
          ok: true,
          type: 'local-project/removal-preflight',
          result: await preflightLocalProjectWorktreeRemoval({
            machineId: this.machineId,
            localProjectId: message.localProjectId,
            originalRootPath: rootPath,
            sessions,
            logger: this.logger,
          }),
        };
      }

      if (message.type === 'local-project/list') {
        return {
          ok: true,
          type: 'local-project/list',
          result: {
            workspaces: await this.listProjectsByWorkspace(),
          },
        };
      }

      if (message.type === 'local-project/git-state') {
        const runtime = await this.resolveWorkspaceRuntime(message.workspaceId);
        const rootPath = await this.resolveWorkspaceProjectRootPath(
          runtime,
          message.localProjectId
        );
        return {
          ok: true,
          type: 'local-project/git-state',
          result: await this.localProjectControlService.getProjectGitState(rootPath),
        };
      }

      if (message.type === 'local-project/list-branches') {
        const runtime = await this.resolveWorkspaceRuntime(message.workspaceId);
        const rootPath = await this.resolveWorkspaceProjectRootPath(
          runtime,
          message.localProjectId
        );
        return {
          ok: true,
          type: 'local-project/list-branches',
          result: await this.localProjectControlService.listProjectBranches(rootPath, {
            query: message.query,
            limit: message.limit,
            cursor: message.cursor,
          }),
        };
      }

      if (message.type === 'local-project/list-files') {
        const runtime = await this.resolveWorkspaceRuntime(message.workspaceId);
        const rootPath = await this.resolveWorkspaceProjectRootPath(
          runtime,
          message.localProjectId
        );
        return {
          ok: true,
          type: 'local-project/list-files',
          result: await this.localProjectControlService.listProjectFiles(rootPath, {
            maxFiles: message.maxFiles,
          }),
        };
      }

      if (message.type === 'local-project/search-files') {
        const runtime = await this.resolveWorkspaceRuntime(message.workspaceId);
        const rootPath = await this.resolveWorkspaceProjectRootPath(
          runtime,
          message.localProjectId
        );
        return {
          ok: true,
          type: 'local-project/search-files',
          result: await this.localProjectControlService.searchProjectFiles(rootPath, {
            query: message.query,
            limit: message.limit,
          }),
        };
      }

      if (message.type === 'local-project/list-dir') {
        const runtime = await this.resolveWorkspaceRuntime(message.workspaceId);
        const rootPath = await this.resolveWorkspaceProjectRootPath(
          runtime,
          message.localProjectId
        );
        return {
          ok: true,
          type: 'local-project/list-dir',
          result: await this.localProjectControlService.listProjectDirectory(
            rootPath,
            message.relativePath,
            { limit: message.limit }
          ),
        };
      }

      if (message.type === 'local-project/list-skills') {
        const runtime = await this.resolveWorkspaceRuntime(message.workspaceId);
        const rootPath = await this.resolveWorkspaceProjectRootPath(
          runtime,
          message.localProjectId
        );
        return {
          ok: true,
          type: 'local-project/list-skills',
          result: await this.localProjectControlService.listProjectSkills(
            rootPath,
            message.skillDirs,
            {
              knownFingerprint: message.knownFingerprint,
              includeDisplayNames: message.includeDisplayNames,
            }
          ),
        };
      }

      if (message.type === 'local-project/list-global-skills') {
        await this.resolveWorkspaceRuntime(message.workspaceId);
        return {
          ok: true,
          type: 'local-project/list-global-skills',
          result: await this.localProjectControlService.listGlobalSkills({
            magpieGatewayUrl: message.magpieGatewayUrl,
            knownFingerprint: message.knownFingerprint,
            includeDisplayNames: message.includeDisplayNames,
          }),
        };
      }

      if (message.type === 'local-project/read-file') {
        const runtime = await this.resolveWorkspaceRuntime(message.workspaceId);
        const rootPath = await this.resolveWorkspaceProjectRootPath(
          runtime,
          message.localProjectId
        );
        return {
          ok: true,
          type: 'local-project/read-file',
          result: await this.localProjectControlService.readProjectFileAsync(
            rootPath,
            message.relativePath,
            {
              maxBytes: message.maxBytes,
            }
          ),
        };
      }

      if (message.type === 'local-project/checkout-branch') {
        const runtime = await this.resolveWorkspaceRuntime(message.workspaceId);
        const rootPath = await this.resolveWorkspaceProjectRootPath(
          runtime,
          message.localProjectId
        );
        return {
          ok: true,
          type: 'local-project/checkout-branch',
          result: await this.localProjectControlService.checkoutProjectBranch(
            rootPath,
            message.branchName
          ),
        };
      }

      if (isLocalProjectWorktreeConfigRequest(message)) {
        const runtime = await this.resolveWorkspaceRuntime(message.workspaceId);
        await this.resolveWorkspaceProjectRootPath(runtime, message.localProjectId);
        return await handleLocalProjectWorktreeConfigRequest(message);
      }

      if (message.type === 'local-project/sync-history') {
        const runtime = await this.resolveWorkspaceRuntime(message.workspaceId);
        const rootPath = await this.resolveWorkspaceProjectRootPath(
          runtime,
          message.localProjectId
        );
        const service = new LocalProjectHistorySyncService(
          runtime.lody.documentManager,
          this.logger,
          {
            workspaceId: message.workspaceId,
            machineId: this.machineId,
            userId: this.userId,
          },
          message.provider
        );
        const result = await service.syncLocalProject({
          localProjectId: message.localProjectId,
          rootPath,
        });
        return {
          ok: true,
          type: 'local-project/sync-history',
          result,
        };
      }

      if (message.type === 'local-project/import-history') {
        const runtime = await this.resolveWorkspaceRuntime(message.workspaceId);
        const rootPath = await this.resolveWorkspaceProjectRootPath(
          runtime,
          message.localProjectId
        );
        const service = new LocalProjectHistorySyncService(
          runtime.lody.documentManager,
          this.logger,
          {
            workspaceId: message.workspaceId,
            machineId: this.machineId,
            userId: this.userId,
          },
          message.provider
        );
        const result = await service.importLocalProjectSessions({
          localProjectId: message.localProjectId,
          rootPath,
          acpSessionIds: message.acpSessionIds,
        });
        return {
          ok: true,
          type: 'local-project/import-history',
          result,
        };
      }

      if (message.type === 'local-project/resolve-history-conflict') {
        const runtime = await this.resolveWorkspaceRuntime(message.workspaceId);
        const rootPath = await this.resolveWorkspaceProjectRootPath(
          runtime,
          message.localProjectId
        );
        const service = new LocalProjectHistorySyncService(
          runtime.lody.documentManager,
          this.logger,
          {
            workspaceId: message.workspaceId,
            machineId: this.machineId,
            userId: this.userId,
          },
          message.provider
        );
        const result = await service.resolveHistoryConflict({
          localProjectId: message.localProjectId,
          rootPath,
          sessionId: message.sessionId,
          acpSessionId: message.acpSessionId,
        });
        return {
          ok: true,
          type: 'local-project/resolve-history-conflict',
          result,
        };
      }

      if (message.type === 'worktree/list-files') {
        return {
          ok: true,
          type: 'worktree/list-files',
          result: await this.localProjectControlService.listWorktreeFiles(
            message.repoFullName,
            message.sessionId,
            { maxFiles: message.maxFiles }
          ),
        };
      }

      if (message.type === 'worktree/read-file') {
        return {
          ok: true,
          type: 'worktree/read-file',
          result: await this.localProjectControlService.readWorktreeFileAsync(
            message.repoFullName,
            message.sessionId,
            message.relativePath,
            { maxBytes: message.maxBytes }
          ),
        };
      }

      return this.toProjectControlError(requestType, 'invalid_request', 'Unsupported request type');
    } catch (error) {
      return this.mapProjectExecutionError(requestType, error);
    }
  }
}
