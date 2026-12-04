import { getWorkspaceFlockDocId } from '@lody/shared';
import { watchPluginOwnerDecisions } from '../plugins/owner-pin-reconciler';
import { projectConfigStore } from '../plugins/project-config-store';
import {
  resolveDeclaredWorkflow,
  bindDeclaredGrantActor,
} from '../plugins/workflow/declared-workflow';
import { encryptedPluginDispatch } from '../plugins/machine-host-port';
import {
  composeMachineHostDispatch,
  type ResolveStandalonePluginOperation,
} from '../plugins/workflow/daemon-command-executor';
import type { LodyPresenceStateMap, ManagedDaemonUpgradeOptions } from '@lody/shared';
import { daemonLossObserver } from './e2ee/client-loss-observer';
import type { AuthorizeEncryptedExecution, EncryptedAgentExecution } from './e2ee/agent-execution';
import { workspaceSupports } from '@lody/shared/workspace-streams-content';
import type { CliE2eeWorkspaceLegacy } from './e2ee/workspace-legacy';
import type { AuthorityStamp } from './e2ee/authority-clock';
import { LoroDocumentManager } from '@/lib/loro/doc';
import { MachineRuntime } from '@/lib/machine-runtime';
import { createSorbetCredentialsHandler } from '@/lib/sorbet-credentials';
import { startSorbetStoreMirrorLoop, type SorbetStoreMirrorLoop } from '@/lib/sorbet-store-mirror';
import { Logger } from '@/utils/logger';
import {
  getServerNow,
  CliType,
  getScheduleRoomId,
  getSessionRoomId,
  type SessionMeta,
  type ScheduleAuthorizationRequest,
  getManagedBuiltinRuntimeByAgentType,
  type LocalProjectId,
  MachineId,
  type SessionId,
  WorkspaceId,
  type LocalSessionControlRequest,
  type LocalSessionControlResponse,
  type LocalMachineRpcRequestValidated,
  type LocalMachineRpcResponse,
  type MachineLifecycleCapability,
} from '@lody/shared';
import { getLoginShellEnvLegacy } from '@/agent/login-shell-env';
import { SessionManager } from '@/session/session-manager';
import { installRoostNodeSessionBackend } from '@/session/roost-node-session';
import { createDaemonRemoteRoostSessionHistoryFactory } from '@/session/roost-remote-session';
import { routeRemoteOwnedSessionHistory } from '@/session/session-backend';
import { createCommandSessionHistoryFactory } from '@/lib/command-runtime';
import pkg from '@/pkg';
import { formatErrorMessage } from '@/utils/format-error';
import type { LocalWorkspaceCatalogService } from '@/lib/local-workspace-catalog';
import type { MachineProcessLifecycleAction } from './machine-lifecycle';
import { traceAsync } from '@/utils/trace-span';
import type { MemoryPressureSnapshotSource } from '@/monitor/memory-pressure-sampler';
import type { WorkspaceWatchCoordinatorApi } from '@/lib/code-collab/workspace-watch-coordinator';
import type { CloudPort } from '@lody/platform';
import { assertRetainedE2eeModeAllowsOpen } from '@/lib/e2ee/retained-binding';
import { encryptedRuntimeCloudPort } from '@/lib/e2ee/runtime-cloud-port';
import type { DaemonWorkspaceAccess } from '@/lib/session-command-environment';

import { Effect } from 'effect';
import type { PluginRuntime } from '../plugins/plugin-runtime';
import type { HostToChildFrame } from '@lody/shared/plugins/ipc-protocol';

const BUILTIN_AGENT_CONFIG_INITIAL_RETRY_DELAY_MS = 10_000;
const BUILTIN_AGENT_CONFIG_MAX_RETRY_DELAY_MS = 5 * 60_000;

interface LodyOptions {
  resolveStandalonePluginOperation?: ResolveStandalonePluginOperation;
  localPlugin?: () => PluginRuntime | undefined;
  /** A successful authenticated ledger read of this encrypted workspace; see Fleet. */
  onEncryptedAuthorityConfirmed?: (startedAt: AuthorityStamp) => void;
  /** True while execution relies on an outage window, with that window's ends. */
  onEncryptedWindowNotice?: (
    active: boolean,
    window?: import('./e2ee/execution-authorization').E2eeAccessWindow
  ) => void;
  remoteAutomation?: {
    handshake: () => Promise<import('@lody/shared/automations').RemoteAutomationHandshake>;
    control: (input: {
      sessionId: string;
      requesterUserId: string;
      operation: import('@lody/shared/automations').RemoteAutomationOperation;
      proof: import('@lody/shared/automations').RemoteAutomationProof;
      responseKey: import('@lody/shared').RpcSecretPublicKey;
    }) => Promise<import('@lody/shared/automations').RemoteAutomationRpcResult>;
  };
  logger: Logger;
  builtinAgentConfigCliTypes?: CliType[];
  supportRegistryAgentTypes?: string[];
  workspaceId: WorkspaceId;
  contentMode?: string;
  authorizeEncryptedExecution?: AuthorizeEncryptedExecution;
  genesisHash?: string;
  workspaceSlug?: string;
  token: string;
  userId: string;
  machineId: MachineId;
  machineName: string;
  localWorkspaceCatalog?: LocalWorkspaceCatalogService;
  memoryPressure: MemoryPressureSnapshotSource;
  machineLifecycleCapability: MachineLifecycleCapability;
  hostsEncryptedWorkspace?: () => boolean;
  prepareManagedUpgrade?: (
    requestId: string,
    target: string,
    upgrade?: ManagedDaemonUpgradeOptions
  ) => Promise<string>;
  closeSessionTerminals?: (sessionId: SessionId) => void;
  hasSessionTerminals?: (sessionId: SessionId, workdir?: string) => boolean;
  /** See `MessageHandlerConfig.readHostedPresenceStates`. */
  readHostedPresenceStates?: () => LodyPresenceStateMap[];
  cleanupLocalProjectWorktreeSetupIfUnreferenced?: (
    localProjectId: LocalProjectId
  ) => Promise<void>;
  onFatalAuthFailure?: (error: Error) => void;
  onStorageWriteFailure?: (error: Error) => void;
  onInboxAvailabilityChange?: (message: string | undefined) => void;
  /** Drain this owner on confirmed member removal or device revocation.
   * `member-removed` ends the account's membership; `device-revoked` retires only
   * this machine identity, so the workspace may re-enrol with a fresh one.
   * The workspace host alone owns receipt-verified member-data erasure. */
  onEncryptedAccessLost?: (
    owner: Lody,
    reason: 'member-removed' | 'device-revoked'
  ) => Promise<void>;
  onProcessLifecycleAction?: (action: MachineProcessLifecycleAction) => void;
  isMachineIdentityRestoreIdle?: () => boolean;
  sealMachineIdentityRestore?: () => boolean;
  workspaceWatchCoordinator?: WorkspaceWatchCoordinatorApi;
  readWorkspaceAccess?: () => DaemonWorkspaceAccess;
  cloudPort: CloudPort;
  /** A verified encrypted owner promoted in place by local pairing activation. `create`
   * takes ownership: it closes this handle itself if it fails before returning. */
  encryptedWorkspace?: CliE2eeWorkspaceLegacy;
}
export class Lody {
  private logger: Logger;
  private userId: string;
  private workspaceId: WorkspaceId;
  private workspaceSlug?: string;
  private token: string;
  private machineId: MachineId;
  private machineName: string;
  private runtime: MachineRuntime;
  private supportRegistryAgentTypes: string[];
  private cleanedUp = false;
  private startingEncryptedHost?: PluginRuntime;
  private encryptedPlugin?: Promise<PluginRuntime | undefined>;
  private stopPluginSync?: () => void;
  private encryptedWorkspace?: CliE2eeWorkspaceLegacy;
  private encryptedRevocation: 'e2ee_member_removed' | 'e2ee_device_revoked' | undefined;
  private startReceipt?: Promise<void>;
  private clientLossReceipt?: ReturnType<typeof daemonLossObserver.register>;
  private clientLossRpcStopped = false;
  private builtinAgentConfigRetryTimer: ReturnType<typeof setTimeout> | undefined;
  private pendingBuiltinAgentConfigRetryCliTypes = new Set<CliType>();
  private builtinAgentConfigRetryAttempt = 0;
  private builtinAgentRegistrationStarted = false;
  /** Publishes this machine's Sorbet store to its Machine Flock; see `sorbet-store-mirror.ts`. */
  private readonly sorbetStoreMirror: SorbetStoreMirrorLoop;

  static async create(options: LodyOptions): Promise<Lody> {
    const handed = options.encryptedWorkspace;
    if (!handed) return Lody.createOwned(options);
    try {
      if (options.contentMode !== 'e2ee') throw new Error('e2ee_workspace_unavailable');
      return await Lody.createOwned(options);
    } catch (error) {
      // Close is idempotent: an owner that already closed it returns the same receipt.
      await handed.close().catch(() => undefined);
      throw error;
    }
  }

  private static async createOwned(options: LodyOptions): Promise<Lody> {
    // Register the optional local Roost adapter before any session document can
    // resolve its backend. The selector remains metadata-driven, so legacy and
    // new Loro sessions continue to use the built-in backend by default.
    installRoostNodeSessionBackend();
    if (
      options.contentMode !== undefined &&
      options.contentMode !== 'plaintext' &&
      options.contentMode !== 'e2ee'
    )
      throw new Error('workspace_mode_unsupported');
    // Every runtime start re-checks the retained pairing binding, so neither a
    // listing nor a stale cached row can open an encrypted workspace as plaintext.
    assertRetainedE2eeModeAllowsOpen(options.userId, {
      id: options.workspaceId,
      contentMode: options.contentMode,
      genesisHash: options.genesisHash,
    });
    const encrypted = options.contentMode === 'e2ee';
    let e2ee: CliE2eeWorkspaceLegacy | undefined;
    let resolveRemovalOwner: (value: Lody | null) => void = () => {};
    const removalOwner = new Promise<Lody | null>((resolve) => {
      resolveRemovalOwner = resolve;
    });
    if (!workspaceSupports({ mode: encrypted ? 'protected' : 'plaintext' }, 'rpc')) {
      if (!options.genesisHash || !options.cloudPort.e2ee)
        throw new Error('e2ee_workspace_unavailable');
      const callbacks = {
        onUnavailable: () => options.logger.debug('e2ee_background_unavailable'),
        onAuthorityConfirmed: options.onEncryptedAuthorityConfirmed,
        onRemoved: async (
          reason: 'member-removed' | 'device-revoked',
          recorded: boolean
        ): Promise<void> => {
          const owner = await removalOwner;
          if (!owner) return;
          owner.encryptedRevocation =
            reason === 'device-revoked' ? 'e2ee_device_revoked' : 'e2ee_member_removed';
          // The probe may fence only a durable exact receipt. Cleanup still stops
          // the owner when that write failed, but it is not a drain proof.
          if (recorded) owner.clientLossReceipt?.loss(owner.encryptedRevocation);
          try {
            await owner.startReceipt?.catch(() => undefined);
            if (options.onEncryptedAccessLost) await options.onEncryptedAccessLost(owner, reason);
            else await owner.cleanup();
            if (!owner.startReceipt) await owner.documentManager.cleanUp();
            owner.clientLossReceipt?.retired();
          } catch (cause) {
            owner.clientLossReceipt?.failed();
            throw cause;
          }
        },
      };
      if (options.encryptedWorkspace) {
        // Activation already verified admission and the current key on this owner.
        e2ee = options.encryptedWorkspace;
        e2ee.adopt(callbacks);
      } else {
        const { openCliE2eeWorkspaceLegacy } = await import('./e2ee/workspace-legacy');
        e2ee = await openCliE2eeWorkspaceLegacy({
          machineId: options.machineId,
          accountId: options.userId,
          workspaceId: options.workspaceId,
          genesisHash: options.genesisHash,
          cloud: options.cloudPort.e2ee,
          onWindowNotice: options.onEncryptedWindowNotice,
          ...callbacks,
        });
      }
      options = {
        ...options,
        cloudPort: encryptedRuntimeCloudPort(options.cloudPort, options.userId),
      };
    }
    let manager: LoroDocumentManager | undefined;
    let encryptedExecution: EncryptedAgentExecution | undefined;
    if (e2ee) {
      if (!options.genesisHash) throw new Error('e2ee_workspace_unavailable');
      const { join } = await import('node:path');
      const { makeEncryptedAgentExecution, lazyExecutionJournal } =
        await import('./e2ee/agent-execution');
      encryptedExecution = makeEncryptedAgentExecution({
        genesis: options.genesisHash,
        workspaceId: options.workspaceId,
        targetMachineId: options.machineId,
        machineUserId: options.cloudPort.identity.userId,
        ledgerIdentity: e2ee.ledgerIdentity,
        authorizeMachineTarget: e2ee.authorizeMachineTarget,
        ...(typeof e2ee.subscribeExecutionEvidence === 'function'
          ? { subscribeEvidence: e2ee.subscribeExecutionEvidence }
          : {}),
        journal: lazyExecutionJournal(join(e2ee.repositoryDirectory, 'execution.sqlite'), Date.now),
        authorizeExecution: options.authorizeEncryptedExecution ?? e2ee.authorizeExecution,
        isExecutionOpen: e2ee.isExecutionOpen,
        authorizeSchedule: (request, localProjectId) =>
          Effect.gen(function* () {
            const owner = manager;
            if (!owner || !e2ee) return { _tag: 'Denied' as const, reason: 'unavailable' };
            const handle = yield* Effect.tryPromise({
              try: () => owner.repo.openPersistedDoc(getScheduleRoomId(request.scheduleId)),
              catch: (cause) => cause,
            });
            const synced = yield* Effect.result(
              Effect.tryPromise({
                try: () =>
                  owner.syncDocOrThrow(getScheduleRoomId(request.scheduleId), {
                    reason: 'schedule:execution-source',
                    timeoutMs: 8_000,
                  }),
                catch: (cause) => cause,
              })
            );
            if (synced._tag === 'Failure')
              return { _tag: 'Denied' as const, reason: 'e2ee_schedule_evidence_pending' };
            return yield* e2ee.authorizeScheduleExecution(request, handle.doc, { localProjectId });
          }),
        onClaim: (userTurnId) =>
          options.logger.debug('[e2ee-rpc-timing]', {
            stage: 'journal',
            journal: 'agent-start',
            userTurnId,
            at: Date.now(),
          }),
        resolveVerifiedOriginal: (intent, lookup) => {
          const owner = manager;
          const loaded = owner?.sessions.get(intent.sessionId as SessionId);
          if (!e2ee || typeof e2ee.resolveVerifiedExecutionOriginal !== 'function')
            return Effect.succeed(undefined);
          const resolve = e2ee.resolveVerifiedExecutionOriginal;
          const fromSession = (session: typeof loaded) => {
            const backend = session?.getSessionBackend?.();
            if (backend?.kind !== 'roost') return resolve(intent, session?.handle?.doc, lookup);
            return resolve(
              intent,
              {
                readUserTurn: async (id) => {
                  const result = await backend.readTurn(id);
                  if (
                    result.state === 'ready' &&
                    result.turn.role === 'user' &&
                    result.turn.id === id
                  )
                    return result.turn;
                  if (result.state !== 'missing') throw new Error('e2ee_history_turn_unavailable');
                  return undefined;
                },
              },
              lookup
            );
          };
          if (loaded || !lookup?.origin || !owner) return fromSession(loaded);
          // A derivation origin may live in a session this daemon has not opened yet.
          return Effect.tryPromise({
            try: () => owner.getOrCreateSessionDoc(intent.sessionId as SessionId),
            catch: (cause) => cause,
          }).pipe(
            Effect.flatMap(fromSession),
            Effect.catch(() => Effect.succeed(undefined))
          );
        },
        ...(typeof e2ee.signingPublicKey === 'string' ? { selfDevice: e2ee.signingPublicKey } : {}),
      });
    }
    // Commands the daemon executes may touch Sessions owned by other machines; their
    // Roost history lives with that owner, never in this machine's owned database.
    // Plaintext daemons read remote-owned Roost sessions via a read-only partial
    // replica over Loro Streams and keep Stage 1 writes on executing-machine RPC.
    const commandHistoryFactory =
      options.cloudPort.kind === 'local'
        ? undefined
        : createCommandSessionHistoryFactory(
            () => {
              if (!manager) throw new Error('Workspace document manager is unavailable');
              return manager;
            },
            {
              token: options.token,
              userId: options.userId,
              userName: options.userId,
              userEmail: '',
              machineId: options.machineId,
              machineName: options.machineName,
            },
            options.workspaceId
          );
    const ownerHistoryRouter = !commandHistoryFactory
      ? undefined
      : routeRemoteOwnedSessionHistory(
          options.machineId,
          e2ee
            ? commandHistoryFactory
            : createDaemonRemoteRoostSessionHistoryFactory(
                {
                  getSync: () => manager?.getRoostRemoteReadSync(),
                  subscribe: (sessionId, listener) =>
                    manager?.subscribeRoostRemoteRead(sessionId, listener) ?? (() => {}),
                },
                commandHistoryFactory
              )
        );
    manager = await traceAsync(
      options.logger,
      'startup.loro_document_manager',
      { workspaceId: options.workspaceId },
      async () =>
        await LoroDocumentManager.create(options.workspaceId, options.userId, options.logger, {
          // The daemon is the only process that resumes LoroDoc rooms from the
          // shared SQLite cursors; one-shot commands keep theirs in memory.
          documentCursorScope: 'shared-durable',
          keepWorkspaceCatalogJoined: true,
          streamsTokens: e2ee?.tokens ?? options.cloudPort.streamsTokens,
          encryptedWorkspace: e2ee,
          cloudBilling: options.cloudPort.billing,
          ownerHistoryRouter,
          onStorageWriteFailure: options.onStorageWriteFailure,
        })
    ).catch(async (error) => {
      resolveRemovalOwner(null);
      await e2ee?.close();
      throw error;
    });
    const lody = new Lody(options, manager, encryptedExecution);
    if (!e2ee && options.cloudPort.streamsTokens) {
      manager.enableRoostCloudHistory(options.machineId);
    }
    lody.encryptedWorkspace = e2ee;
    if (e2ee)
      lody.clientLossReceipt = daemonLossObserver.register(
        {
          machineId: options.machineId,
          accountId: options.userId,
          workspaceId: options.workspaceId,
          deviceKey: e2ee.signingPublicKey,
        },
        () => {
          const work = lody.runtime.inspectClientLoss();
          return work
            ? { ...work, intakeClosed: work.intakeClosed && lody.clientLossRpcStopped }
            : null;
        },
        e2ee.inspectClientLossAuthority
      );
    resolveRemovalOwner(lody);
    return lody;
  }

  constructor(
    public readonly options: LodyOptions,
    public readonly documentManager: LoroDocumentManager,
    encryptedExecution?: EncryptedAgentExecution
  ) {
    this.logger = options.logger;

    this.userId = options.userId;
    this.workspaceId = options.workspaceId;
    this.workspaceSlug = options.workspaceSlug ?? undefined;
    this.token = options.token;
    this.machineId = options.machineId;
    this.machineName = options.machineName;
    this.supportRegistryAgentTypes = options.supportRegistryAgentTypes ?? [];
    this.sorbetStoreMirror = startSorbetStoreMirrorLoop({
      document: documentManager,
      machineId: this.machineId,
      logger: this.logger,
    });
    documentManager.workflowSessionAuthority = async (id, installation, project, role) => {
      const identity = this.encryptedWorkspace,
        daemon = this.startingEncryptedHost ?? (await this.encryptedPlugin);
      if (!identity || !daemon) throw Error('Workflow authorization unavailable');
      const { Registry } = await import('../plugins/workflow/plugin-registry');
      const lease = await daemon.runPromise(Effect.map(Registry, (r) => r.workflowLease(id)));
      if (!lease || lease.installationId !== installation)
        throw Error('Workflow installation changed');
      const proof = await identity.verifyDeclaredWorkflowGrant(lease.signature, this.machineId);
      const a = proof.approval;
      if (
        a.action !== 'grant' ||
        !a.allowed_ops.includes('sessions.create') ||
        a.plugin_id !== id ||
        a.machineDigest !== lease.machineDigest ||
        a.targetDevice !== identity.signingPublicKey ||
        (a.allowed_role_ids !== '*' && !a.allowed_role_ids.includes(role)) ||
        (a.allowed_project_ids !== '*' && !a.allowed_project_ids.includes(project))
      )
        throw Error('Workflow approval mismatch');
      return () => {
        identity.pluginAuthoritySignal.throwIfAborted();
        if (!lease.isCurrent() || !proof.isCurrent()) throw Error('Workflow approval withdrawn');
      };
    };
    documentManager.workflowMachineId = this.machineId;
    documentManager.pluginRuntime = async () => {
      if (
        this.cleanedUp ||
        this.encryptedRevocation ||
        this.encryptedWorkspace?.pluginAuthoritySignal.aborted ||
        process.env.LODY_PLUGIN_SAFE_MODE === '1'
      )
        return undefined;
      return options.contentMode === 'e2ee'
        ? (this.startingEncryptedHost ?? (await this.encryptedPlugin))
        : options.localPlugin?.();
    };
    this.runtime = new MachineRuntime({
      sessionManagerFactory: () =>
        new SessionManager(
          this.logger,
          this.token,
          this.machineId,
          this.workspaceId,
          documentManager,
          { cloudPort: options.cloudPort }
        ),
      workspaceDocument: documentManager,
      memoryPressure: options.memoryPressure,
      handlerConfig: {
        pluginRpc: async (request, actor, signal) => {
          if (this.cleanedUp || process.env.LODY_PLUGIN_SAFE_MODE === '1')
            throw new Error('Plugin host unavailable');
          const daemon =
            options.contentMode === 'e2ee' ? await this.encryptedPlugin : options.localPlugin?.();
          if (
            !daemon ||
            this.cleanedUp ||
            this.encryptedRevocation ||
            this.encryptedWorkspace?.pluginAuthoritySignal.aborted
          )
            throw new Error('Plugin host unavailable');
          const { Registry } = await import('../plugins/workflow/plugin-registry');
          signal?.throwIfAborted();
          if (request.method === 'plugin/control' && request.params.action === 'resolve-proposal') {
            const decision = request.params.decision;
            if (
              !actor.machineOwner ||
              !actor.userId ||
              request.workspaceId !== this.workspaceId ||
              request.machineId !== this.machineId
            )
              throw Error('Owner required');
            const { decidePluginProposal, proposalLedgerDir } =
              await import('./plugin-proposal-decision');
            const { pluginProposalMetaSchema } = await import('@lody/shared/plugins/proposal');
            const session = await documentManager.getOrCreateSessionDoc(
              decision.sessionId as import('@lody/shared').SessionId
            );
            const { createSessionBackend } = await import('../session/session-backend');
            const backend = await createSessionBackend(session);
            if (backend.kind !== 'loro')
              throw Error('Proposal decision unavailable for history backend');
            const turnId = `plugin-proposal-${decision.requestId}`;
            const read = async () => {
              const row = await backend.readTurn(turnId);
              if (
                row.state !== 'ready' ||
                row.turn.role !== 'system' ||
                row.turn.items?.length !== 1
              )
                throw Error('Proposal card missing');
              const item = row.turn.items[0];
              if (
                !item ||
                typeof item !== 'object' ||
                !('name' in item) ||
                item.name !== 'plugin_proposal' ||
                !('type' in item) ||
                item.type !== 'system_notice' ||
                !('meta' in item)
              )
                throw Error('Invalid proposal card');
              return { turn: row.turn, meta: pluginProposalMetaSchema.parse(item.meta) };
            };
            return decidePluginProposal({
              root: proposalLedgerDir(),
              workspaceId: request.workspaceId,
              machineId: request.machineId,
              actor,
              params: decision,
              signal,
              now: getServerNow,
              readCard: async () => (await read()).meta,
              updateCard: async (meta) => {
                const { turn } = await read();
                await session.sessionData.commands.replaceTurn(turnId, {
                  ...turn,
                  items: [{ type: 'system_notice', name: 'plugin_proposal', meta }],
                });
                await documentManager.repo.flush();
              },
              activate: (meta, path) =>
                daemon.runPromise(
                  Effect.flatMap(Registry, (r) => r.activateProposal(meta, path)),
                  { signal }
                ),
            });
          }
          const identity = this.encryptedWorkspace;
          if (
            request.method === 'plugin/control' &&
            request.params.action === 'manage-workflow-grant'
          )
            actor = await bindDeclaredGrantActor({
              params: request.params.grant,
              actor,
              identity,
              machineId: this.machineId,
              projectExists: (id) => this.runtime.workflowProjectExists(id),
            });
          return daemon.runPromise(
            Effect.flatMap(Registry, (r) =>
              r.machineRpc(request, { ...actor, targetDevice: identity?.signingPublicKey })
            ),
            { signal }
          );
        },
        sorbetCredentials: createSorbetCredentialsHandler(documentManager, this.machineId),
        refreshSorbetStoreMirror: () => this.sorbetStoreMirror.refresh(),
        token: this.token,
        encryptedWorkspace: options.contentMode === 'e2ee',
        encryptedExecution: options.contentMode === 'e2ee' ? encryptedExecution : undefined,
        workspaceId: this.workspaceId,
        workspaceSlug: this.workspaceSlug,
        userId: this.userId,
        machineId: this.machineId,
        machineName: this.machineName,
        cliVersion: pkg.version,
        machineLifecycleCapability: options.machineLifecycleCapability,
        hostsEncryptedWorkspace: options.hostsEncryptedWorkspace,
        prepareManagedUpgrade: options.prepareManagedUpgrade,
        supportRegistryAgentTypes: this.supportRegistryAgentTypes,
        ...(options.localWorkspaceCatalog
          ? { localWorkspaceCatalog: options.localWorkspaceCatalog }
          : {}),
        closeSessionTerminals: options.closeSessionTerminals,
        hasSessionTerminals: options.hasSessionTerminals,
        readHostedPresenceStates: options.readHostedPresenceStates,
        cleanupLocalProjectWorktreeSetupIfUnreferenced:
          options.cleanupLocalProjectWorktreeSetupIfUnreferenced,
        onInboxAvailabilityChange: options.onInboxAvailabilityChange,
        onFatalAuthFailure: options.onFatalAuthFailure,
        onProcessLifecycleAction: options.onProcessLifecycleAction,
        isMachineIdentityRestoreIdle: options.isMachineIdentityRestoreIdle,
        sealMachineIdentityRestore: options.sealMachineIdentityRestore,
        workspaceWatchCoordinator: options.workspaceWatchCoordinator,
        readWorkspaceAccess: options.readWorkspaceAccess,
        remoteAutomation: options.remoteAutomation,
        cloudPort: options.cloudPort,
      },
      logger: this.logger,
    });
  }

  async admitPluginEvent(frame: Omit<Extract<HostToChildFrame, { type: 'event' }>, 'contextId'>) {
    const payload = frame.payload as {
      session?: {
        workspaceId?: string;
        machineId?: string;
        sessionId?: string;
        projectId?: string;
      };
    };
    const s = payload?.session;
    if (
      !s?.sessionId ||
      s.workspaceId !== this.workspaceId ||
      s.machineId !== this.machineId ||
      this.cleanedUp ||
      this.encryptedRevocation
    )
      return false;
    const record = await this.documentManager.repo.getDocMeta(
      getSessionRoomId(s.sessionId as SessionId)
    );
    const m = record?.meta as SessionMeta | undefined;
    if (
      record?.deleted ||
      !m ||
      m.id !== s.sessionId ||
      m.machineId !== this.machineId ||
      m.userId !== this.userId ||
      !!m.isArchived !== (frame.eventType === 'session.archived') ||
      (m.project?.kind === 'local' ? m.project.localProjectId : undefined) !== s.projectId
    )
      return false;
    return (
      !this.encryptedWorkspace ||
      (!this.encryptedWorkspace.pluginAuthoritySignal.aborted &&
        !m.parentSessionId &&
        (await this.documentManager.authorizeEncryptedSessionRead({
          machineId: m.machineId,
          rootSessionId: m.id,
          requesterUserId: this.userId,
          sessionOwnerUserId: m.userId,
          localProjectId: m.project?.kind === 'local' ? m.project.localProjectId : undefined,
        })))
    );
  }
  async start(): Promise<void> {
    if (this.encryptedRevocation) throw new Error(this.encryptedRevocation);
    return (this.startReceipt = this.startRuntime());
  }

  private async startRuntime(): Promise<void> {
    // Warm PATH for synchronous terminal callbacks; launchers still observe cached probe failures.
    void getLoginShellEnvLegacy().catch(() => undefined);
    await traceAsync(
      this.logger,
      'startup.machine_runtime',
      { workspaceId: this.workspaceId },
      async () => await this.runtime.initialize()
    );
    if (this.encryptedWorkspace && process.env.LODY_PLUGIN_SAFE_MODE !== '1') {
      const identity = this.encryptedWorkspace;
      this.encryptedPlugin ??= (async () => {
        const [{ makePluginRuntime, Registry }, { identityPluginVault }, { join }] =
          await Promise.all([
            import('../plugins/plugin-runtime'),
            import('../plugins/identity-plugin-vault'),
            import('node:path'),
          ]);
        const root = join(identity.repositoryDirectory, 'plugins');
        if (this.cleanedUp || this.encryptedRevocation || identity.pluginAuthoritySignal.aborted)
          throw Error('Plugin identity closed');
        const resolve: ResolveStandalonePluginOperation = resolveDeclaredWorkflow({
          workspaceId: this.workspaceId,
          machineId: this.machineId,
          identity,
          manager: this.documentManager,
          lease: (id, instance) =>
            host.runPromise(Effect.map(Registry, (r) => r.workflowLease(id, instance))),
          projectExists: (id) => this.runtime.workflowProjectExists(id),
          stopSession: (sid, turn) => {
            const h = this.runtime.getMessageHandler();
            if (!h) throw Error('Runtime unavailable');
            return h.stopDeclaredWorkflowSession(sid, turn);
          },
          forkSession: (sid, turn, principal, authorize) => {
            const h = this.runtime.getMessageHandler();
            if (!h) throw Error('Runtime unavailable');
            return h.forkDeclaredWorkflowSession(sid, turn, principal, authorize);
          },
          sessionScope: (id) => this.runtime.resolveSessionExecutionScope(id),
        });
        const host: PluginRuntime = makePluginRuntime(
          root,
          this.workspaceId,
          this.machineId,
          (m) => this.logger.warn(m),
          identityPluginVault(root),
          encryptedPluginDispatch(composeMachineHostDispatch(resolve)),
          undefined,
          (frame) => this.admitPluginEvent(frame),
          projectConfigStore(() => this.documentManager, this.workspaceId, this.machineId)
        );
        this.startingEncryptedHost = host;
        const stop = () => {
          void host.dispose().catch(() => this.logger.warn('Plugin shutdown failed'));
        };
        identity.pluginAuthoritySignal.addEventListener('abort', stop, { once: true });
        try {
          await host.runPromise(
            Effect.flatMap(Registry, (r) => r.start),
            { signal: identity.pluginAuthoritySignal }
          );
          identity.pluginAuthoritySignal.throwIfAborted();
          if (this.cleanedUp || this.encryptedRevocation) throw Error('Plugin identity closed');
          void this.watchOwnerPins(host, identity).catch(() =>
            this.logger.warn('Workspace plugin sync unavailable')
          );
          return host;
        } catch (error) {
          identity.pluginAuthoritySignal.removeEventListener('abort', stop);
          await host.dispose();
          throw error;
        } finally {
          this.startingEncryptedHost = undefined;
        }
      })().catch(() => {
        this.logger.warn('Encrypted plugin host unavailable');
        return undefined;
      });
      await this.encryptedPlugin;
      identity.pluginAuthoritySignal.throwIfAborted();
      if (this.encryptedRevocation || this.cleanedUp) throw Error('Plugin identity closed');
    }
    await this.encryptedWorkspace?.startRpc(
      this.machineId,
      (input) => this.runtime.offerEncryptedRpcTurn(input),
      (event) => this.logger.debug('[e2ee-rpc-timing]', event),
      (request, context) => this.runtime.handleEncryptedFeatureRpc(request, context),
      (sessionId) => this.runtime.resolveSessionHistoryAccessTarget(sessionId),
      (sessionId) => this.runtime.resolveSessionExecutionScope(sessionId)
    );
    this.documentManager.ensureMachineFlockDocJoined(this.machineId, { reason: 'lody-start' });
    this.sorbetStoreMirror.start();
  }

  private async watchOwnerPins(host: PluginRuntime, identity: CliE2eeWorkspaceLegacy) {
    const { Registry } = await import('../plugins/workflow/plugin-registry');
    const room = await this.documentManager.repo.openFlockDoc(
      getWorkspaceFlockDocId(this.workspaceId)
    );
    const pins = watchPluginOwnerDecisions({
      flock: room.flock,
      owner: this.userId,
      machine: this.machineId,
      signal: identity.pluginAuthoritySignal,
      verify: identity.verifyOwnerPin,
      installed: async (id) =>
        (
          (await host.runPromise(
            Effect.flatMap(Registry, (r) => r.dispatch({ action: 'list' }))
          )) as { plugins: { pluginId: string }[] }
        ).plugins.some((p) => p.pluginId === id),
      install: (pin, signal, verify) =>
        host.runPromise(
          Effect.flatMap(Registry, (r) => r.reconcileOwnerPin(pin, this.userId, signal, verify)),
          { signal }
        ),
      flush: () => this.documentManager.repo.flush(),
      warn: () => this.logger.warn('Owner plugin sync deferred'),
    });
    this.stopPluginSync = pins.stop;
    if (this.cleanedUp || identity.pluginAuthoritySignal.aborted) this.stopPluginSync();
    else {
      identity.pluginAuthoritySignal.addEventListener('abort', this.stopPluginSync, { once: true });
      void pins.refresh();
    }
  }

  async registerAgent(cliTypes: CliType[]): Promise<void> {
    if (this.cleanedUp) {
      return;
    }
    await this.runtime.initialize();
    if (this.cleanedUp) {
      return;
    }
    if (this.documentManager.hasCompletedInitialMetaSync()) {
      await this.ensureBuiltinAgentConfigsOrRetry(cliTypes);
    } else {
      this.logger.debug(
        `[agent-config] Initial meta sync is not complete for workspace ${this.workspaceId}; deferring builtin agent registration`
      );
      let detachMetaSyncedListener: (() => void) | null = null;
      // The listener and initial-sync promise can signal the same sync.
      let registered = false;
      const registerAfterMetaSync = async () => {
        detachMetaSyncedListener?.();
        detachMetaSyncedListener = null;
        if (registered || this.cleanedUp) {
          return;
        }
        registered = true;
        await this.ensureBuiltinAgentConfigsOrRetry(cliTypes);
      };
      detachMetaSyncedListener = this.documentManager.onMetaRoomSynced(() => {
        void registerAfterMetaSync().catch((error: unknown) => {
          this.logger.debug(
            `[agent-config] Deferred builtin agent registration failed: ${formatErrorMessage(error)}`
          );
        });
      });
      void this.documentManager
        .waitForInitialMetaSync()
        .then(async (completed) => {
          if (!completed || this.cleanedUp) {
            return;
          }
          await registerAfterMetaSync();
        })
        .catch((error: unknown) => {
          this.logger.debug(
            `[agent-config] Deferred builtin agent registration failed: ${formatErrorMessage(error)}`
          );
        });
    }
  }

  private async ensureBuiltinAgentConfigsOrRetry(cliTypes: CliType[]): Promise<void> {
    if (this.cleanedUp) {
      return;
    }
    let completed = false;
    try {
      completed = await this.ensureBuiltinAgentConfigs(cliTypes);
    } catch (error) {
      this.logger.debug(`[agent-config] Builtin registration failed: ${formatErrorMessage(error)}`);
    }
    if (!completed) {
      this.scheduleBuiltinAgentConfigRetry(cliTypes);
      return;
    }
    this.builtinAgentConfigRetryAttempt = 0;
  }

  private async ensureBuiltinAgentConfigs(cliTypes: CliType[]): Promise<boolean> {
    if (cliTypes.length === 0) {
      return true;
    }
    const syncedMachineFlock = await this.documentManager.syncMachineFlockDoc(this.machineId, {
      reason: 'builtin-agent-registration',
    });
    if (!syncedMachineFlock) {
      this.logger.debug(
        `[agent-config] Machine Flock sync is not complete for workspace ${this.workspaceId} machine ${this.machineId}; skipping builtin agent registration for this attempt`
      );
      return false;
    }

    // "Not in the list" cannot tell "never created" from "just removed by the user".
    // Removal intent lives in this set; skipping it adds a removed provider back on
    // every startup.
    const optedOut = await this.documentManager.getBuiltinAgentOptOuts(this.machineId);

    let completed = true;
    for (const cliType of cliTypes) {
      try {
        const builtinRuntime = getManagedBuiltinRuntimeByAgentType(cliType);
        if (!builtinRuntime) {
          continue;
        }
        if (optedOut.has(cliType)) {
          this.logger.debug(
            `[agent-config] Skipping builtin agent registration for ${cliType} on machine ${this.machineId}; the user removed it on this machine`
          );
          continue;
        }
        // Keep the legacy row as the sole Pi provider until its owner confirms
        // migration. Check legacy first so a completed migration is then caught
        // by the builtin lookup below, rather than creating a second provider.
        if (
          cliType === 'pi' &&
          (await this.documentManager.hasAgentConfig('registry', 'pi-acp', this.machineId))
        ) {
          continue;
        }
        const has = await this.documentManager.hasAgentConfig('builtin', cliType, this.machineId);
        if (!has) {
          await this.documentManager.createAgentConfig(
            'builtin',
            cliType,
            this.machineId,
            builtinRuntime.displayName
          );
        }
      } catch (error) {
        completed = false;
        this.logger.debug(
          `[agent-config] Builtin ${cliType} registration failed: ${formatErrorMessage(error)}`
        );
      }
    }
    return completed;
  }

  private scheduleBuiltinAgentConfigRetry(cliTypes: CliType[]): void {
    if (cliTypes.length === 0 || this.cleanedUp) {
      return;
    }

    for (const cliType of cliTypes) {
      this.pendingBuiltinAgentConfigRetryCliTypes.add(cliType);
    }

    if (this.builtinAgentConfigRetryTimer) {
      return;
    }

    const delayMs = this.nextBuiltinAgentConfigRetryDelayMs();
    this.logger.debug(
      `[agent-config] Scheduling builtin agent registration retry in ${delayMs}ms for workspace ${this.workspaceId} machine ${this.machineId}`
    );
    this.builtinAgentConfigRetryTimer = setTimeout(() => {
      this.builtinAgentConfigRetryTimer = undefined;
      if (this.cleanedUp) {
        this.pendingBuiltinAgentConfigRetryCliTypes.clear();
        return;
      }

      const retryCliTypes = [...this.pendingBuiltinAgentConfigRetryCliTypes];
      this.pendingBuiltinAgentConfigRetryCliTypes.clear();
      void this.registerAgent(retryCliTypes).catch((error: unknown) => {
        this.scheduleBuiltinAgentConfigRetry(retryCliTypes);
        this.logger.debug(
          `[agent-config] Retried builtin agent registration failed: ${formatErrorMessage(error)}`
        );
      });
    }, delayMs);
    this.builtinAgentConfigRetryTimer.unref?.();
  }

  private nextBuiltinAgentConfigRetryDelayMs(): number {
    const multiplier = 2 ** Math.min(this.builtinAgentConfigRetryAttempt, 5);
    this.builtinAgentConfigRetryAttempt += 1;
    return Math.min(
      BUILTIN_AGENT_CONFIG_INITIAL_RETRY_DELAY_MS * multiplier,
      BUILTIN_AGENT_CONFIG_MAX_RETRY_DELAY_MS
    );
  }

  prepareForShutdown = () => this.runtime.prepareForShutdown();
  stopNewIdentityRestoreDispatch = () => this.runtime.stopNewIdentityRestoreDispatch();

  cleanup = async () => {
    this.stopPluginSync?.();
    this.cleanedUp = true;
    this.sorbetStoreMirror.stop();
    if (this.builtinAgentConfigRetryTimer) {
      clearTimeout(this.builtinAgentConfigRetryTimer);
      this.builtinAgentConfigRetryTimer = undefined;
    }
    this.pendingBuiltinAgentConfigRetryCliTypes.clear();
    this.builtinAgentConfigRetryAttempt = 0;
    try {
      await this.encryptedWorkspace?.stopRpc();
      this.clientLossRpcStopped = true;
    } finally {
      try {
        await this.runtime.cleanup();
      } finally {
        await (await this.encryptedPlugin)?.dispose();
      }
    }
  };

  async dispatchEncryptedPluginControl(
    command: import('../plugins/plugin-control-approval').PluginControlEnvelope['command']
  ) {
    const identity = this.encryptedWorkspace;
    const host = await this.encryptedPlugin;
    if (
      !identity ||
      !host ||
      this.encryptedRevocation ||
      this.cleanedUp ||
      identity.pluginAuthoritySignal.aborted
    )
      throw Error('Encrypted plugin owner unavailable');
    const { Registry } = await import('../plugins/workflow/plugin-registry');
    if (command.action === 'install-npm') {
      const current = await identity.authorizeWorkspacePluginInstall();
      const { inspectPinnedNpmPackage } = await import('../plugins/plugin-package');
      const { entry } = await inspectPinnedNpmPackage(command.path, command.source);
      if (JSON.stringify(entry.permissions) !== JSON.stringify(command.permissions))
        throw Error('npm permission disclosure changed');
      const { getWorkspaceFlockDocId, writeWorkspacePluginToFlock } = await import('@lody/shared');
      const docId = getWorkspaceFlockDocId(this.workspaceId);
      await this.documentManager.syncFlockDocOrThrow(docId, {
        timeoutMs: 10_000,
        reason: 'workspace-npm-install',
      });
      const handle = await this.documentManager.repo.openFlockDoc(docId);
      identity.pluginAuthoritySignal.throwIfAborted();
      if (!current()) throw Error('Workspace plugin installation forbidden');
      const result = await host.runPromise(
        Effect.flatMap(Registry, (r) =>
          r.installOwnerNpm(entry, identity.pluginAuthoritySignal, () => {
            if (!current()) throw Error('Workspace plugin installation forbidden');
          })
        ),
        { signal: identity.pluginAuthoritySignal }
      );
      identity.pluginAuthoritySignal.throwIfAborted();
      if (!current() || this.cleanedUp || this.encryptedRevocation)
        throw Error('Encrypted plugin owner unavailable');
      writeWorkspacePluginToFlock(handle.flock, entry);
      await this.documentManager.repo.flush();
      return result;
    }
    return host.runPromise(Effect.flatMap(Registry, (r) => r.dispatch(command)));
  }
  async dispatchLocalControl(
    message: LocalSessionControlRequest,
    options: { onResponse?: (response: LocalSessionControlResponse) => void } = {}
  ): Promise<LocalSessionControlResponse[]> {
    const responses = await this.runtime.dispatchLocalMessageForResponse(message, options);
    return responses as LocalSessionControlResponse[];
  }

  async dispatchLocalMachineRpc(
    message: LocalMachineRpcRequestValidated,
    signal?: AbortSignal
  ): Promise<LocalMachineRpcResponse> {
    return await this.runtime.dispatchLocalMachineRpc(message, signal);
  }

  async dispatchRemoteMachineRpcProxy(
    message: LocalMachineRpcRequestValidated,
    signal?: AbortSignal,
    deadlineAtMs?: number
  ): Promise<LocalMachineRpcResponse> {
    return await this.runtime.dispatchRemoteMachineRpcProxy(message, signal, deadlineAtMs);
  }

  isControlPlaneReady(): boolean {
    // Ready == nothing needs recovering. Deliberately NOT gated on
    // `isTransportConnected()`: that is the raw aggregate status, which reads
    // `connecting` whenever any room is lazily joining — ordinary churn in a
    // workspace with thousands of rooms, not a degraded control plane. See
    // `LoroStreamsHealth` in `loro/connection-recovery.ts`.
    return !this.documentManager.isTransportRecovering();
  }

  isControlPlaneRecovering(): boolean {
    return this.documentManager.isTransportRecovering();
  }

  isRemoteBridgeAttached(): boolean {
    return this.runtime.isRemoteBridgeAttached();
  }

  getActiveSessionCount(): number {
    return this.runtime.getActiveSessionCount();
  }

  isMachineIdentityRestoreIdle(): boolean {
    return this.runtime.isMachineIdentityRestoreIdle();
  }

  async authorizeScheduleExecution(request: ScheduleAuthorizationRequest): Promise<boolean> {
    if (this.options.contentMode !== 'e2ee') return true;
    if (!this.encryptedWorkspace || this.cleanedUp) return false;
    const handle = await this.documentManager.repo.openPersistedDoc(
      getScheduleRoomId(request.scheduleId)
    );
    const result = await this.encryptedWorkspace.authorizeScheduleExecutionLegacy(
      request,
      handle.doc
    );
    return result._tag === 'Authorized';
  }

  hasAutomationSessionWork(sessionId: SessionId): boolean {
    return this.runtime.getMessageHandler()?.hasAutomationSessionWork(sessionId) ?? true;
  }

  getAutomationSessionAuthority() {
    const handler = this.runtime.getMessageHandler();
    if (!handler) throw new Error('AUTOMATION_SESSION_OWNER_UNAVAILABLE');
    return handler.getAutomationSessionAuthority();
  }

  hasAutomationTurnWork(sessionId: SessionId): boolean {
    return this.runtime.getMessageHandler()?.hasAutomationTurnWork(sessionId) ?? true;
  }

  /** Local pairing completion wakes ledger verification and key installation, never trusts a remote admission hint. */
  async confirmEncryptedWorkspacePairing(intent: {
    pairingSessionId: string;
    frontendSigningPublicKey: string;
    signingPublicKey: string;
  }): Promise<boolean> {
    if (!this.encryptedWorkspace) throw new Error('e2ee_workspace_unavailable');
    if ((await this.encryptedWorkspace.status()).devicePublicKey !== intent.signingPublicKey)
      return false;
    await this.encryptedWorkspace.confirmPairing(intent);
    await this.refreshEncryptedWorkspace(intent.signingPublicKey);
    return true;
  }

  async refreshEncryptedWorkspace(expectedSigningPublicKey: string): Promise<boolean> {
    if (!this.encryptedWorkspace) throw new Error('e2ee_workspace_unavailable');
    if ((await this.encryptedWorkspace.status()).devicePublicKey !== expectedSigningPublicKey)
      return false;
    await this.encryptedWorkspace.refresh();
    if (!(await this.encryptedWorkspace.status()).hasCurrentKey)
      throw new Error('e2ee_waiting_for_key');
    return true;
  }

  async attachRemoteBridge(): Promise<void> {
    void this.encryptedWorkspace?.refresh();
    await this.runtime.attachRemoteBridge();
    this.startBuiltinAgentRegistration();
  }

  private startBuiltinAgentRegistration(): void {
    if (this.builtinAgentRegistrationStarted || this.cleanedUp) {
      return;
    }
    this.builtinAgentRegistrationStarted = true;
    void traceAsync(
      this.logger,
      'startup.agent_registration',
      { workspaceId: this.workspaceId },
      async () => await this.registerAgent(this.options.builtinAgentConfigCliTypes ?? [])
    ).catch((error: unknown) => {
      this.builtinAgentRegistrationStarted = false;
      this.scheduleBuiltinAgentConfigRetry(this.options.builtinAgentConfigCliTypes ?? []);
      this.logger.debug(
        `[agent-config] Background builtin agent registration failed for workspace ${this.workspaceId}: ${formatErrorMessage(
          error
        )}`
      );
    });
  }

  async detachRemoteBridge(): Promise<void> {
    await this.runtime.detachRemoteBridge();
  }

  async handleRemoteAccessRevoked(): Promise<void> {
    await this.runtime.handleRemoteAccessRevoked();
  }

  async resolveSessionWorkdir(sessionId: SessionId): Promise<string | null> {
    return await this.runtime.resolveSessionWorkdir(sessionId);
  }

  async resolveAutomationWorkdir(sessionId: SessionId): Promise<string | null> {
    const manager = this.runtime.getSessionManager();
    return manager ? await manager.resolveSessionWorkdir(sessionId) : null;
  }

  getConnectedRoomCount(): number {
    return this.documentManager.getConnectedRoomCount();
  }
}
