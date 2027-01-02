import { isPluginMachineRequest } from '@lody/shared/plugins/machine-rpc';
import { daemonLossProbeEnabled } from './e2ee/client-loss-observer';
import { e2eeFeatureTarget, e2eeRpcPolicy, isE2eeReadQuery } from '@lody/shared/e2ee-rpc';
import { ENCRYPTED_ORDINARY_HANDLER_WRITES } from '@lody/loro-streams-rpc';
import type { EncryptedFeatureContext } from './e2ee/feature-rpc';
import {
  isLocalOnlyMemoryProvider,
  isMachineOwnerGitHubControlAction,
  type LocalSessionControlRequestValidated,
  type LocalSessionControlResponse,
  type LocalMachineRpcRequestValidated,
  type LocalMachineRpcResponse,
  type MachineId,
  type SessionId,
} from '@lody/shared';
import {
  MessageHandler,
  type MessageDispatchContext,
  type MessageHandlerConfig,
} from '@/lib/message-handler';
import { MessageProcessor } from '@/lib/message-processor';
import { SessionGCManager, loadGCConfig } from '@/lib/session-gc-manager';
import { SessionChildProcessActivityTracker } from '@/lib/session-child-process-activity';
import { SessionManager } from '@/session/session-manager';
import { LoroDocumentManager } from '@/lib/loro/doc';
import { Logger } from '@/utils/logger';
import { traceAsync } from '@/utils/trace-span';
import { CliResourceMonitor } from '@/monitor/cli-resource-monitor';
import type { MemoryPressureSnapshotSource } from '@/monitor/memory-pressure-sampler';
import { readLoroWasmMemoryStats } from '@/lib/loro/wasm-runtime-health';
import { loroWasmMemoryRecovery } from '@/lib/loro/wasm-memory-recovery';

const isEncryptedOrdinaryHandlerWrite = (method: string) =>
  (ENCRYPTED_ORDINARY_HANDLER_WRITES as readonly string[]).includes(method);

export interface MachineRuntimeOptions {
  sessionManagerFactory: () => SessionManager;
  workspaceDocument: LoroDocumentManager;
  handlerConfig: MessageHandlerConfig;
  logger: Logger;
  memoryPressure: MemoryPressureSnapshotSource;
  /**
   * 最大并发处理的 session 数量
   * @default 30
   */
  maxConcurrentSessions?: number;
}

export class MachineRuntime {
  /** Trusted encrypted ingress only; actual side effects still enter the shared execution gate. */
  async offerEncryptedRpcTurn(input: import('@lody/shared/e2ee-rpc').E2eeDispatchInput) {
    if (!this.options.handlerConfig.encryptedWorkspace) throw new Error('e2ee_rpc_unavailable');
    return this.requireHandler().offerEncryptedRpcTurn(input);
  }
  /** Verified encrypted feature ingress reuses same-member machine authority. */
  async handleEncryptedFeatureRpc(
    request: import('@lody/shared/local-machine-rpc').LocalMachineRpcRequest,
    context?: EncryptedFeatureContext
  ) {
    // Sorbet's credential/Provider stores, machine Git host stores and memory repos are
    // the owner's: every method, read or write, needs the verified signer context.
    if (
      (request.method.startsWith('sorbet/') ||
        request.method === 'machine/git-host-control' ||
        request.method === 'machine/memory-repo') &&
      !context
    )
      throw new Error('e2ee_feature_unavailable');
    // Owner-only policy entries must execute as this machine's own membership. The
    // receiver already refuses members fast; this is the last gate before side effects.
    // `context.requester` names a signer only for Session, project and plugin work, so a
    // machine-scoped method must never be gated on it.
    if (e2eeRpcPolicy(request.method)?.ownerOnly === true && context?.machineOwner !== true)
      throw new Error('Verified machine owner required');
    if (
      request.method === 'machine/git-host-control' &&
      isMachineOwnerGitHubControlAction(request.params.action) &&
      context?.machineOwner !== true
    )
      return {
        ok: false as const,
        code: 'e2ee_machine_not_owned',
        error: 'Verified machine owner required',
      };
    const config = this.options.handlerConfig;
    if (
      !config.encryptedWorkspace ||
      request.workspaceId !== config.workspaceId ||
      request.machineId !== config.machineId
    )
      throw new Error('e2ee_feature_scope');
    if (
      request.method === 'plugin/control' &&
      (!context?.pluginMachineOwner ||
        !context.requester ||
        (request.params.action !== 'inspect' && !context.requester.personalDevice) ||
        request.ownerSessionId ||
        context.signal.aborted ||
        context.requester.accountId !== config.userId ||
        !context.authority?.isCurrent() ||
        context.authority.signal.aborted)
    )
      return { ok: false as const, code: 'forbidden', error: 'Verified machine owner required' };
    if (request.method === 'plugin/control' && request.params.action === 'manage-workflow-grant') {
      if (
        !context?.pluginMachineOwner ||
        !context.grantSignature ||
        !context.authority?.isCurrent() ||
        !context.requester ||
        !config.pluginRpc
      )
        throw Error('Verified machine owner required');
      return {
        ok: true as const,
        result: await config.pluginRpc(
          request,
          {
            userId: context.requester.accountId,
            machineOwner: true,
            declaredGrantSignature: context.grantSignature,
          },
          AbortSignal.any([context.signal, context.authority.signal])
        ),
      };
    }
    if (isPluginMachineRequest(request)) {
      if (
        !context?.requester ||
        !context.authority?.isCurrent() ||
        context.authority.signal.aborted
      )
        return {
          ok: false as const,
          code: 'forbidden',
          error: 'Verified plugin requester required',
        };
      return this.requireHandler().handlePluginMachineRpc(
        request,
        context.requester.accountId,
        context.pluginMachineOwner === true,
        AbortSignal.any([context.signal, context.authority.signal]),
        context.pluginScope,
        context.authority.isCurrent
      );
    }
    if (request.method === 'session/fork') {
      // Owners and shared members fork; the request must name its verified signer.
      const requester = context?.requester;
      if (!requester || request.params.requestedByUserId !== requester.accountId)
        throw new Error('e2ee_feature_requester');
      return this.requireHandler().handleEncryptedSessionFork(
        request.params,
        requester.executionUserId
      );
    }
    const target = e2eeFeatureTarget(request).kind;
    if (target === 'session' || target === 'project') {
      if (!context?.requester) throw new Error('e2ee_feature_requester');
      return this.requireHandler().handleEncryptedSessionWork(request, context.requester);
    }
    if ('requestedByUserId' in request.params && request.params.requestedByUserId !== config.userId)
      throw new Error('e2ee_feature_requester');
    if (isE2eeReadQuery(request.method, request.params)) {
      if (!context) throw new Error('e2ee_rpc_unavailable');
      return this.requireHandler().readEncryptedMachineRequest(request, context);
    }
    if (isEncryptedOrdinaryHandlerWrite(request.method)) {
      if (!context) throw new Error('e2ee_rpc_unavailable');
      return this.requireHandler().readEncryptedMachineRequest(request, context);
    }
    if (
      request.method === 'ios-simulator/control' ||
      request.method === 'android-emulator/control'
    ) {
      if (!context?.authority || context.authority.signal.aborted || !context.authority.isCurrent())
        throw new Error('e2ee_feature_unavailable');
      return this.requireHandler().handleEncryptedDevicePreview(request, context);
    }
    if (request.method === 'machine/acp-interaction') {
      if (!context?.authority || context.authority.signal.aborted || !context.authority.isCurrent())
        throw new Error('e2ee_feature_unavailable');
      return this.requireHandler().handleEncryptedAcpInteraction(request, context);
    }
    if (request.method === 'machine/agent-config') {
      if (!context?.authority || context.authority.signal.aborted || !context.authority.isCurrent())
        throw new Error('e2ee_feature_unavailable');
      return this.requireHandler().handleEncryptedAgentConfig(request, context);
    }
    // This ingress ends in the local dispatcher but arrives from another
    // device, so account memory providers stay with the local channel.
    if (request.method === 'machine/memory' && isLocalOnlyMemoryProvider(request.params.providerId))
      throw new Error('e2ee_feature_unavailable');
    return this.dispatchLocalMachineRpc(request, context?.signal, {
      allowMachineOwnerGitHubCredentials: context?.machineOwner === true,
      ...(context?.requester?.accountId
        ? { verifiedActorUserId: context.requester.accountId }
        : {}),
    });
  }
  async workflowProjectExists(id: string) {
    return !!(await this.requireSessionManager().resolveLocalProjectRootPath(
      id as import('@lody/shared').LocalProjectId
    ));
  }
  resolveSessionHistoryAccessTarget(sessionId: string) {
    return this.requireHandler().resolveSessionHistoryAccessTarget(sessionId as SessionId);
  }
  resolveSessionExecutionScope(sessionId: string) {
    return this.requireHandler().resolveSessionExecutionScope(sessionId as SessionId);
  }
  private handler: MessageHandler | null = null;
  private clientLossHandler: MessageHandler | null = null;
  inspectClientLoss() {
    const handler = this.handler ?? this.clientLossHandler;
    if (!handler) return null;
    const observed = handler.inspectClientLoss();
    const processor = this.messageProcessor.inspectClientLoss();
    return {
      intakeClosed: processor.stopped && observed.watcherStopped,
      pending: {
        processorActive: processor.active,
        processorQueued: processor.queued,
        watcherChecks: observed.watcherChecks,
        executionTurns: observed.executionTurns,
        executionBookkeeping: observed.executionBookkeeping,
      },
    };
  }
  private sessionManager: SessionManager | null = null;
  private readonly messageProcessor: MessageProcessor;
  private gcManager: SessionGCManager | null = null;
  private unregisterLoroMemoryEvictor: (() => void) | null = null;
  private resourceMonitor: CliResourceMonitor | null = null;
  private initialized = false;
  private remoteBridgeAttached = false;
  // Serialize attach, detach and revoke. Attach must not wait for meta sync and delay revocation.
  private bridgeTransitionQueue: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: MachineRuntimeOptions) {
    this.messageProcessor = new MessageProcessor(
      options.logger,
      options.maxConcurrentSessions ?? 30
    );
  }

  async initialize(): Promise<{
    sessionManager: SessionManager;
    messageHandler: MessageHandler;
  }> {
    if (this.initialized) {
      return {
        sessionManager: this.requireSessionManager(),
        messageHandler: this.requireHandler(),
      };
    }

    this.options.logger.debug('Initializing machine runtime');
    this.sessionManager = this.options.sessionManagerFactory();
    await traceAsync(this.options.logger, 'startup.session_manager', undefined, async () =>
      this.sessionManager!.initialize()
    );
    this.options.logger.debug('Session manager initialized');

    this.handler = new MessageHandler(
      this.sessionManager,
      this.options.workspaceDocument,
      this.options.logger,
      this.options.handlerConfig
    );
    const machineId = this.options.handlerConfig.machineId as MachineId;
    this.resourceMonitor = new CliResourceMonitor(
      machineId,
      this.sessionManager,
      this.handler,
      this.options.memoryPressure,
      this.options.logger
    );
    this.options.workspaceDocument.configureMachineMonitor(
      machineId,
      () => this.resourceMonitor?.sample() ?? Promise.reject(new Error('Resource monitor stopped'))
    );
    this.initializeGCManager();
    this.initialized = true;

    await traceAsync(this.options.logger, 'startup.machine_registration', undefined, async () =>
      this.handler!.registerMachine()
    );
    void this.handler.ensureMachineRegistered();
    await traceAsync(this.options.logger, 'startup.dispatch_watcher', undefined, async () =>
      this.handler!.startSessionDispatchWatcher()
    );
    // Must run after bootstrapOwnedSessions loaded the sessions map; before it the reset sees an empty list.
    void this.handler.resetMachineDisconnectedSessionsToIdle();
    // Recover backfill tasks dropped by a prior CLI restart (blobs still on disk = pending).
    // Non-blocking; no-ops until the remote bridge enables backfill (local-first gating).
    void this.handler.scanAndBackfillLocalSessionFiles();
    this.options.logger.debug('Machine runtime initialized');

    return {
      sessionManager: this.sessionManager,
      messageHandler: this.handler,
    };
  }

  getMessageHandler(): MessageHandler | null {
    return this.handler;
  }

  getSessionManager(): SessionManager | null {
    return this.sessionManager;
  }

  async resolveSessionWorkdir(sessionId: SessionId): Promise<string | null> {
    const sessionManager = this.requireSessionManager();
    const pendingSession = sessionManager.getPendingSession(sessionId);
    if (pendingSession) {
      const session = await pendingSession;
      return session.getWorkdir();
    }
    return sessionManager.getSession(sessionId)?.getWorkdir() ?? null;
  }

  getActiveSessionCount(): number {
    return this.handler?.getActiveTurnCount() ?? 0;
  }

  isMachineIdentityRestoreIdle(): boolean {
    return this.handler?.isIdentityRestoreExecutionIdle() ?? false;
  }

  isRemoteBridgeAttached(): boolean {
    return this.remoteBridgeAttached;
  }

  /**
   * Run one remote-bridge state transition at a time (single-writer queue,
   * mirroring `runRemoteTransportOp` in loro/doc.ts). Attach, detach, and
   * revoke bodies never interleave, so a completed successful attach can never
   * be torn down by the failure/rollback path of a racing or superseded one.
   */
  private runBridgeTransition<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.bridgeTransitionQueue.then(fn, fn);
    this.bridgeTransitionQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  async attachRemoteBridge(): Promise<void> {
    await this.runBridgeTransition(() => this.attachRemoteBridgeInner());
  }

  private async attachRemoteBridgeInner(): Promise<void> {
    // The fleet re-runs this on every workspace-list tick; checked inside the queued body so it observes every earlier transition.
    if (this.remoteBridgeAttached) {
      return;
    }
    const handler = this.requireHandler();
    this.activateRemoteServices(handler);
    // Dual-author: the CLI only uploads its own ops, so no meta catch-up gate — room recovery converges.
    await this.options.workspaceDocument.attachRemoteStreamsTransport();
    this.remoteBridgeAttached = true;
    // The enable flag flips synchronously here; the scan is background work driven by cloud reachability.
    void handler.enableRemoteBackfillAndScan().catch((error: unknown) => {
      this.options.logger.debug(
        `Remote backfill scan failed after bridge attach: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    });
    handler.recheckPendingSessionAccess('remote-bridge-online');
  }

  private activateRemoteServices(handler: MessageHandler): void {
    void Promise.resolve(handler.activateRemoteServices()).catch((error: unknown) => {
      this.options.logger.warn(
        `Failed to activate remote services: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    });
  }

  async detachRemoteBridge(): Promise<void> {
    await this.runBridgeTransition(async () => {
      this.remoteBridgeAttached = false;
      this.handler?.pauseMachineAccessRegistration?.();
      this.handler?.disableRemoteBackfill();
      await this.options.workspaceDocument.detachRemoteStreamsTransport();
    });
  }

  async handleRemoteAccessRevoked(): Promise<void> {
    // Serialized behind any in-flight attach; disableRemoteBackfill bumps the authorization generation, so uploads started by a preceding attach abort instead of adopting revoked output (S5 撤权不上传).
    await this.runBridgeTransition(async () => {
      this.remoteBridgeAttached = false;
      const handler = this.requireHandler();
      handler.pauseMachineAccessRegistration?.();
      handler.disableRemoteBackfill();
      await this.options.workspaceDocument.detachRemoteStreamsTransport();
      await handler.cancelActiveTurnsForRemoteRevocation();
      handler.recheckPendingSessionAccess('remote-access-revoked');
    });
  }

  /** Cancel every running turn, keeping pending input (the formats-v1 §4.5 halt). */
  async cancelActiveTurns(): Promise<void> {
    await this.handler?.cancelActiveTurnsForRemoteRevocation();
  }

  stopNewIdentityRestoreDispatch(): void {
    this.messageProcessor.stop();
    this.handler?.stopNewIdentityRestoreDispatch();
  }

  async prepareForShutdown(): Promise<void> {
    this.messageProcessor.stop();
    await this.handler?.prepareForShutdown();
  }

  async cleanup(): Promise<void> {
    this.options.workspaceDocument.clearMachineMonitorProvider();
    this.resourceMonitor = null;
    this.unregisterLoroMemoryEvictor?.();
    this.unregisterLoroMemoryEvictor = null;
    if (this.gcManager) {
      this.gcManager.stop();
      this.gcManager = null;
    }

    this.messageProcessor.stop();
    this.handler?.cancelPendingPermissionRequests();
    this.handler?.cancelPendingHistorySubscriptions();
    await this.prepareForShutdown();
    await this.messageProcessor.drainWithTimeout(5000);

    if (this.handler) {
      if (daemonLossProbeEnabled) this.clientLossHandler = this.handler;
      await this.handler.cleanup();
      this.handler = null;
    } else {
      await this.sessionManager?.cleanUp();
    }

    this.sessionManager = null;
    this.initialized = false;
  }

  async dispatchLocalMessageForResponse(
    message: LocalSessionControlRequestValidated,
    options: { onResponse?: (response: LocalSessionControlResponse) => void } = {}
  ): Promise<LocalSessionControlResponse[]> {
    if (
      this.options.handlerConfig.encryptedWorkspace &&
      message.type.startsWith('session/preview-')
    )
      throw new Error('e2ee_feature_unavailable');
    const handler = this.requireHandler();
    const dispatchStartedAt = Date.now();
    this.options.logger.debug(
      `Local control dispatch started type=${message.type} sessionId=${
        'sessionId' in message ? message.sessionId : 'N/A'
      } active=${this.messageProcessor.getActiveSessions()} waiting=${this.messageProcessor.getQueueSize()}`
    );

    return await new Promise<LocalSessionControlResponse[]>((resolve, reject) => {
      this.messageProcessor.enqueue(message, async (nextMessage) => {
        const responses: LocalSessionControlResponse[] = [];
        let settled = false;
        const resolveOnce = () => {
          if (settled) {
            return;
          }
          settled = true;
          this.options.logger.debug(
            `Local control dispatch resolved type=${message.type} sessionId=${
              'sessionId' in message ? message.sessionId : 'N/A'
            } duration=${Date.now() - dispatchStartedAt}ms responses=${
              responses.length
            } active=${this.messageProcessor.getActiveSessions()} waiting=${this.messageProcessor.getQueueSize()}`
          );
          resolve([...responses]);
        };
        const rejectOnce = (error: unknown) => {
          if (settled) {
            return;
          }
          settled = true;
          this.options.logger.debug(
            `Local control dispatch rejected type=${message.type} sessionId=${
              'sessionId' in message ? message.sessionId : 'N/A'
            } duration=${Date.now() - dispatchStartedAt}ms: ${
              error instanceof Error ? error.message : String(error)
            }`
          );
          reject(error);
        };
        const context: MessageDispatchContext = {
          source: 'local',
          send: (response) => {
            const typed = response as LocalSessionControlResponse;
            responses.push(typed);
            options.onResponse?.(typed);

            const isImmediateCreateResponse =
              nextMessage.type === 'session/create' &&
              typed.type === 'session/create_response' &&
              typed.sessionId === nextMessage.sessionId;
            const isImmediateChatResponse =
              nextMessage.type === 'session/chat' &&
              typed.type === 'session/chat_response' &&
              typed.sessionId === nextMessage.sessionId &&
              typed.userTurnId === nextMessage.userTurnId;

            if (isImmediateCreateResponse || isImmediateChatResponse) {
              resolveOnce();
            }
          },
        };

        try {
          await handler.handleMessage(nextMessage, context);
          resolveOnce();
        } catch (error) {
          rejectOnce(error);
          throw error;
        }
      });
    });
  }

  async dispatchLocalMachineRpc(
    message: LocalMachineRpcRequestValidated,
    signal?: AbortSignal,
    options?: { allowMachineOwnerGitHubCredentials?: boolean; verifiedActorUserId?: string }
  ): Promise<LocalMachineRpcResponse> {
    if (
      this.options.handlerConfig.encryptedWorkspace &&
      (isPluginMachineRequest(message) || message.method === 'session/dispatch-turn')
    )
      throw new Error('e2ee_feature_unavailable');
    const handler = this.requireHandler();
    return await handler.handleLocalMachineRpc(message, signal, options);
  }

  setBotTriggers(
    service: import('@/automations/connectors/service').BotTriggerService | undefined
  ): void {
    this.handler?.setBotTriggers(service);
  }

  setBotCollabRequests(
    service: import('@/bot/bot-collab-request-service').BotCollabRequestService | undefined
  ): void {
    this.handler?.setBotCollabRequests(service);
  }

  createBotCollabAttachmentPort():
    | import('@/bot/bot-collab-attachments').BotCollabAttachmentPort
    | undefined {
    return this.handler?.createBotCollabAttachmentPort();
  }

  async syncBotPrObservations(
    meta: import('@lody/shared').SessionMeta,
    observations: readonly {
      readonly url: string;
      readonly status: import('@lody/shared').PrStatus;
      readonly headSha?: string;
      readonly mergeState: import('@lody/shared').SessionPullRequestMergeState | null;
    }[],
    members?: readonly import('@lody/shared').SessionMeta[]
  ): Promise<void> {
    await this.handler?.syncBotPrObservations(meta, observations, members);
  }

  enqueueSessionCheck(sessionId: SessionId): void {
    this.handler?.enqueueSessionCheck(sessionId);
  }

  readBotStoreDiagnostics(sessionId: SessionId) {
    const handler = this.handler;
    if (!handler) return { cursors: [], operations: [] };
    return handler.readBotStoreDiagnostics(sessionId);
  }

  getBotChannelMediaStore():
    | import('@/automations/connectors/types').BotChannelMediaStore
    | undefined {
    return this.handler?.getBotChannelMediaStore();
  }

  async dispatchRemoteMachineRpcProxy(
    message: LocalMachineRpcRequestValidated,
    signal?: AbortSignal,
    deadlineAtMs?: number
  ): Promise<LocalMachineRpcResponse> {
    const handler = this.requireHandler();
    return await handler.handleRemoteMachineRpcProxy(message, signal, deadlineAtMs);
  }

  private initializeGCManager(): void {
    if (!this.handler) {
      return;
    }

    const handler = this.handler;
    const gcConfig = loadGCConfig();
    const childProcessActivity = new SessionChildProcessActivityTracker({
      readAccounting: async (sessionId) => {
        const session = this.sessionManager?.getSession(sessionId);
        if (!session || session.hasLiveAgentProcess?.() === false) return null;
        return (await session.readResourceAccounting?.()) ?? null;
      },
      logger: this.options.logger,
    });

    this.gcManager = new SessionGCManager(gcConfig, {
      ...handler.getGCSessionSources(),
      getNativeWork: (sessionId) => handler.getNativeWork(sessionId),
      probeActiveChildProcesses: (targets) => childProcessActivity.probeSessions(targets),
      hasActiveTurn: (sessionId) => handler.hasActiveTurn(sessionId),
      hasActiveGoal: async (sessionId) => await handler.hasActiveGoal(sessionId),
      hasPendingUpdates: (sessionId) => handler.hasPendingUpdates(sessionId),
      hasPendingUserWork: async (sessionId) => await handler.hasPendingUserWork(sessionId),
      isArchiveInFlight: (sessionId) => handler.isArchiveInFlight(sessionId),
      cleanSession: async (sessionId) => {
        await handler.cleanSessionForGC(sessionId);
        childProcessActivity.forgetSession(sessionId);
      },
      memoryPressure: this.options.memoryPressure,
      readWasmMemory: readLoroWasmMemoryStats,
      requestWasmRecovery: (trigger) => loroWasmMemoryRecovery.recover(trigger),
      logger: this.options.logger,
    });

    this.gcManager.start();
    const gcManager = this.gcManager;
    this.unregisterLoroMemoryEvictor?.();
    this.unregisterLoroMemoryEvictor = loroWasmMemoryRecovery.registerEvictor((trigger) =>
      gcManager.evictIdleForWasmPressure(trigger)
    );

    handler.setReadMemoryPressureReason(async () => gcManager.readMemoryPressureReason());
    handler.setEvictForMemoryPressure(async (excludeSessionId) => {
      if (this.gcManager) {
        return await this.gcManager.evictForMemoryPressure(excludeSessionId);
      }
      return {
        availableMemoryBytes: 0,
        thresholdBytes: 0,
        hadMemoryPressure: false,
        stillUnderPressure: false,
        evictedSessionIds: [],
        pressureReason: null,
      };
    });
  }

  private requireSessionManager(): SessionManager {
    if (!this.sessionManager) {
      throw new Error('Session manager has not been initialized');
    }
    return this.sessionManager;
  }

  private requireHandler(): MessageHandler {
    if (!this.handler) {
      throw new Error('Message handler has not been initialized');
    }
    return this.handler;
  }
}
