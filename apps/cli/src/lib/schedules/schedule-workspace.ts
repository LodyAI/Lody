import { createHash, randomUUID } from 'node:crypto';
import { ScheduleRepository } from '@lody/shared/schedule-repository';
import { notificationLabel } from '@lody/shared/notifications';
import type { RepoRoomSubscription } from 'loro-repo';
import {
  canonicalScheduleJson,
  getScheduleRegistryFlockDocId,
  getScheduleRoomId,
  getServerNow,
  getSessionRoomId,
  isLoroRepoDocDeleted,
  isScheduleImportFenced,
  isWorkspaceServicePrincipalForWorkspace,
  ScheduledMessageSchema,
  scheduleDefinitionFingerprint,
  scheduleRegistryKeys,
  type ScheduleRegistryRow,
  ScheduleRuntimeRowSchema,
  type ScheduleAuthorizationRequest,
  type SessionId,
  type SessionMeta,
  type WorkspaceId,
  getMachineRoomId,
  getMachineFlockDocId,
  getMachineFlockLocalProjects,
  readMachineFlockRowsFromFlock,
  type MachineMeta,
  type AgentConfigId,
  hasPendingUserTurnActivation,
} from '@lody/shared';
import type { AuthContext } from '../command-runtime';
import type { WorkspaceSummary } from '../workspace';
import {
  canUseMachineForCliToken,
  isMissingPublicFunctionError,
  reconcileMachineScheduleAlarmsForCliToken,
  type CloudMachineScheduleAlarm,
  type ReconcileMachineScheduleAlarmsInput,
} from '../workspace';
import type { TonboHoldHandle } from '../tonbo-hold';
import type { LoroDocumentManager } from '../loro/doc';
import type { Logger } from '@/utils/logger';
import { createSessionBackend } from '@/session/session-backend';
import { streamsRoomBinding } from '../loro/streams-room-binding';
import {
  buildScheduleRunTarget,
  withScheduledMessageInput,
  resolveScheduleAgentRunConfig,
  resolveScheduleRunMcpServerIds,
  buildScheduleSessionCreateOptions,
  destinationSessionProblem,
  mapSchedulePrepareError,
  scheduleDestinationSessionId,
  scheduleRequiredLocalProjectId,
} from './schedule-run-preparation';
import { readMergedAgentConfigById } from '../agent-config-machine-flock';
import {
  commitPreparedSessionDispatch,
  isPreparedSessionDispatched,
  materializePreparedSessionInput,
  type PreparedSessionInput,
} from '../prepared-session-input';
import { createScheduleSyncGate } from './schedule-sync-gate';
import { ScheduleStore } from './schedule-store';
import { ScheduleEngine, ScheduleConfigurationError } from './schedule-engine';
import { isQuotaReservationCandidate } from './quota-reservation';

// Ticks plan Schedules serially, so this wait delays every other Schedule. A
// timeout blocks only this definition until the next tick retries it.
const DEFINITION_SYNC_TIMEOUT_MS = 8_000;
export const SCHEDULE_DUE_SOON_WINDOW_MS = 90_000;
export const MAX_CLOUD_MACHINE_ALARMS_PER_BATCH = 200;
const DEFAULT_ALARM_RECONCILE_COOLDOWN_MS = 60_000;
const DEFAULT_ALARM_RECONCILE_MISSING_FN_COOLDOWN_MS = 10 * 60_000;
const DEFAULT_ALARM_RECONCILE_TIMEOUT_MS = 10_000;

/** Collect minimal wake-alarm metadata for enabled timed schedules owned by this machine. */
export function collectEnabledTimedScheduleAlarms(
  rows: readonly ScheduleRegistryRow[],
  options: {
    userId: string;
    machineId: string;
    managedCloudMachine?: boolean;
  }
): CloudMachineScheduleAlarm[] {
  return rows
    .filter(
      (row) =>
        row.machineId === options.machineId &&
        row.enabled &&
        row.trigger.kind !== 'manual' &&
        (options.managedCloudMachine ? row.ownerId.length > 0 : row.ownerId === options.userId)
    )
    .map((row) => ({
      scheduleId: row.scheduleId,
      ownerUserId: row.ownerId,
      enabled: true,
      trigger: row.trigger,
      activeFrom: row.activeFrom,
    }))
    .sort((a, b) => a.scheduleId.localeCompare(b.scheduleId));
}

/** Deterministic content hash for cloud-machine schedule alarm reconciliation dedupe. */
export function hashScheduleAlarmSnapshot(alarms: readonly CloudMachineScheduleAlarm[]): string {
  return createHash('sha256').update(canonicalScheduleJson(alarms)).digest('hex');
}

export type ScheduleWorkspaceHandle = {
  evaluate: () => Promise<void>;
  flushReconcile?: () => Promise<void>;
  dispose: () => Promise<void>;
};

export async function createScheduleWorkspace(args: {
  manager: LoroDocumentManager;
  workspace: WorkspaceSummary;
  auth: AuthContext;
  localOnly: boolean;
  isEncryptedWorkspace?: boolean;
  tonboHold?: TonboHoldHandle;
  now?: () => number;
  reconcileCloudAlarms?: (
    input: ReconcileMachineScheduleAlarmsInput,
    options?: { signal?: AbortSignal }
  ) => Promise<void>;
  reconcileRetryCooldownMs?: number;
  reconcileMissingFunctionCooldownMs?: number;
  reconcileTimeoutMs?: number;
  storeFilename?: string;
  authorize?: (request: ScheduleAuthorizationRequest) => Promise<boolean>;
  authorizeMember?: (request: { ownerId: string; localProjectId?: string }) => Promise<boolean>;
  logger: Logger;
  /** Run completion: the chat's own Turns plus delegated Operations it still awaits. */
  hasSessionWork: (sessionId: SessionId) => boolean;
  dispatchQuotaSchedule: (
    run: import('./schedule-store').ScheduleRun<PreparedSessionInput>,
    prepared: PreparedSessionInput
  ) => Promise<'dispatched' | 'discarded'>;
  /** Message admission: only work that occupies the chat's own Turns. */
  hasSessionTurnWork: (sessionId: SessionId) => boolean;
  /** Quota reset time for a definitively exhausted agent binding; see ScheduleEnginePorts. */
  capacityRetryAt?: (
    run: import('./schedule-store').ScheduleRun<PreparedSessionInput>
  ) => Promise<number | undefined>;
}): Promise<ScheduleWorkspaceHandle> {
  const { manager, workspace, auth } = args;
  const workspaceId = workspace.id as WorkspaceId;
  const repository = new ScheduleRepository(manager.repo, workspaceId);
  const store = new ScheduleStore<PreparedSessionInput>(args.storeFilename);
  const registry = await manager.repo.openFlockDoc(getScheduleRegistryFlockDocId(workspaceId));
  const subscriptions: RepoRoomSubscription[] = [];
  const cleanups: (() => void)[] = [];
  const isPlaintextWorkspace =
    (workspace.contentMode === undefined || workspace.contentMode === 'plaintext') &&
    workspace.genesisHash === undefined &&
    args.isEncryptedWorkspace !== true;
  const isManagedCloudMachine =
    !args.localOnly &&
    isPlaintextWorkspace &&
    isWorkspaceServicePrincipalForWorkspace(auth.userId, workspaceId);

  let disposed = false;
  let dueSoonInPass = false;
  let lastReconciledAlarmHash: string | undefined;
  let pendingReconcileSnapshot: {
    hash: string;
    alarms: CloudMachineScheduleAlarm[];
    startedAt: number;
  } | null = null;
  let reconcileInFlight: Promise<void> | null = null;
  let reconcileAbortController: AbortController | null = null;
  let reconcileCooldownUntilMs = 0;
  const clock = args.now ?? getServerNow;
  const reconcileAlarms = args.reconcileCloudAlarms ?? reconcileMachineScheduleAlarmsForCliToken;
  const reconcileCooldownMs = args.reconcileRetryCooldownMs ?? DEFAULT_ALARM_RECONCILE_COOLDOWN_MS;
  const reconcileMissingFnCooldownMs =
    args.reconcileMissingFunctionCooldownMs ?? DEFAULT_ALARM_RECONCILE_MISSING_FN_COOLDOWN_MS;
  const reconcileTimeoutMs = args.reconcileTimeoutMs ?? DEFAULT_ALARM_RECONCILE_TIMEOUT_MS;
  let cloudGate: ReturnType<typeof createScheduleSyncGate> | undefined;
  const isReady = () => args.localOnly || cloudGate?.isReady() === true;
  const disabled = process.env.LODY_SCHEDULES_DISABLED === '1';
  const resolveTarget = async (
    run: import('./schedule-store').ScheduleRun<PreparedSessionInput>
  ) => {
    const agent = run.definition.agent;
    const machineRecord = await manager.repo.getDocMeta(getMachineRoomId(auth.machineId));
    const machine = machineRecord?.meta as MachineMeta | undefined;
    const agentConfig = await readMergedAgentConfigById(
      manager.repo,
      workspaceId,
      auth.machineId,
      agent.agentConfigId as AgentConfigId
    );
    if (
      !machine ||
      isLoroRepoDocDeleted(machineRecord!) ||
      machine.ownerUserId !== auth.userId ||
      !agentConfig.config ||
      agentConfig.config.machineId !== auth.machineId
    )
      throw new ScheduleConfigurationError('OWNER_OR_AGENT_UNAVAILABLE');
    // A schedule without a project is a plain chat run; there is no working
    // directory to validate, and no local ledger entry to require.
    const project = run.definition.project;
    const requiredLocalProjectId = scheduleRequiredLocalProjectId(project);
    if (requiredLocalProjectId !== undefined) {
      const flock = await manager.repo.openFlockDoc(
        getMachineFlockDocId(workspaceId, auth.machineId)
      );
      const projects = getMachineFlockLocalProjects(
        readMachineFlockRowsFromFlock(flock.flock, { families: ['localProject'] })
      );
      if (!projects[requiredLocalProjectId])
        throw new ScheduleConfigurationError('PROJECT_UNAVAILABLE');
    }
    const destinationSessionId = scheduleDestinationSessionId(
      run.definition.scheduleId,
      run.definition.destination
    );
    if (destinationSessionId) {
      const sessionRecord = await manager.repo.getDocMeta(getSessionRoomId(destinationSessionId));
      const problem = destinationSessionProblem({
        destination: run.definition.destination,
        session: !sessionRecord?.meta
          ? { kind: 'absent' }
          : isLoroRepoDocDeleted(sessionRecord)
            ? { kind: 'deleted' }
            : { kind: 'present', meta: sessionRecord.meta as SessionMeta },
        userId: isManagedCloudMachine ? run.definition.ownerId : auth.userId,
        machineId: auth.machineId,
        agentConfigId: agent.agentConfigId,
      });
      if (problem || (run.message && (sessionRecord?.meta as SessionMeta | undefined)?.isArchived))
        throw new ScheduleConfigurationError(problem ?? 'SESSION_UNAVAILABLE');
      // A timed message waits for this chat rather than interrupting its active turn.
      // Delegated Operations still running elsewhere do not occupy this chat.
      if (run.message && args.hasSessionTurnWork(destinationSessionId))
        throw new ScheduleConfigurationError('SESSION_BUSY');
    }
    return buildScheduleRunTarget({
      targetMachine: machine,
      agentConfig: agentConfig.config,
      project,
    });
  };
  const engine = new ScheduleEngine<PreparedSessionInput>({
    ...(args.capacityRetryAt ? { capacityRetryAt: args.capacityRetryAt } : {}),
    workspaceId,
    machineId: auth.machineId,
    userId: auth.userId,
    store,
    now: clock,
    disabled: () => disabled || disposed,
    ready: isReady,
    encrypted: !isPlaintextWorkspace,
    managedCloudMachine: isManagedCloudMachine,
    authorize: args.authorize,
    authorizeMember: isManagedCloudMachine
      ? (args.authorizeMember ??
        (async ({ ownerId, localProjectId }) => {
          const verdict = await canUseMachineForCliToken({
            token: auth.token,
            workspaceId,
            machineId: auth.machineId,
            requesterUserId: ownerId,
            ...(localProjectId ? { localProjectId } : {}),
          });
          return verdict.allowed;
        }))
      : undefined,
    list: () => repository.list(),
    importFenced: async (row) =>
      isScheduleImportFenced(
        (await manager.repo.getDocMeta(getScheduleRoomId(row.scheduleId)))?.meta,
        workspaceId,
        row.activationId
      ),
    read: async (id) => {
      if (!args.localOnly)
        await manager.syncDocOrThrow(getScheduleRoomId(id), {
          reason: 'schedule:definition',
          timeoutMs: DEFINITION_SYNC_TIMEOUT_MS,
        });
      return repository.read(id);
    },
    validateTarget: async (run) => {
      await resolveTarget(run);
    },
    prepare: async (run) => {
      const { prepareSessionInput, resolveTurnDispatchConfig } = await import('@/commands/session');
      const target = await resolveTarget(run);
      const agent = await resolveScheduleAgentRunConfig(
        manager,
        workspaceId,
        auth.machineId,
        run.definition.agent
      );
      const mcpServerIds = await resolveScheduleRunMcpServerIds({
        manager,
        workspaceId,
        machineId: auth.machineId,
        definition: run.definition,
        message: run.message,
        localOnly: args.localOnly,
      });
      const expectedSessionOwnerId = isManagedCloudMachine ? run.definition.ownerId : auth.userId;
      let prepared: PreparedSessionInput;
      try {
        prepared = await prepareSessionInput(
          auth,
          workspace,
          manager,
          run.prompt,
          {
            ...buildScheduleSessionCreateOptions({
              sessionId: run.sessionId as SessionId,
              userTurnId: run.userTurnId,
              agentConfigId: agent.agentConfigId,
              title: run.definition.title,
              project: run.definition.project,
            }),
            sessionOwnerUserId: expectedSessionOwnerId,
            ...(run.message
              ? {
                  agentRoleId: run.message.agentRoleId ?? undefined,
                  agentRoleRevision: run.message.agentRoleRevision,
                  agentRoleSnapshot: run.message.agentRoleSnapshot,
                  agentRolePromptPrefix: run.message.rolePromptPrefix,
                }
              : {}),
          },
          {
            ...resolveTurnDispatchConfig({}),
            ...agent,
            inheritSessionDefaults: false,
            mcpServerIds,
          },
          target
        );
      } catch (error) {
        throw mapSchedulePrepareError(error);
      }
      if (isManagedCloudMachine && expectedSessionOwnerId !== auth.userId) {
        prepared.userTurn = {
          ...prepared.userTurn,
          userId: expectedSessionOwnerId,
          author: { v: 1, kind: 'human', userId: expectedSessionOwnerId },
        };
      }
      if (run.message) {
        const inputBlocks = run.message.inputBlocks;
        if (
          inputBlocks.some(
            (block) =>
              block.type === 'local_attachment' &&
              (workspace.contentMode === 'e2ee' || block.machineId !== run.machineId)
          )
        )
          throw new Error('Local attachment belongs to another machine');
        prepared = withScheduledMessageInput(
          prepared,
          ScheduledMessageSchema.parse({ ...run.message, inputBlocks })
        );
      }
      if (
        prepared.meta.machineId !== run.machineId ||
        prepared.meta.userId !== expectedSessionOwnerId
      )
        throw new Error('Schedule target ownership changed');
      prepared.meta.scheduleId = run.scheduleId;
      prepared.userTurn.scheduleRun = {
        scheduleId: run.scheduleId,
        turnId: prepared.userTurn.id,
        title: notificationLabel(run.definition.title) ?? '',
        ...(workspace.contentMode === 'e2ee'
          ? {
              definitionFingerprint: run.definitionFingerprint,
              ...(run.manual ? { manualRunKey: run.runKey } : {}),
            }
          : {}),
      };
      prepared.source = {
        id: run.sourceEntryId,
        role: 'system',
        timestamp: new Date(run.plannedAt).toISOString(),
        items: [
          {
            type: 'text',
            text: `Scheduled task: ${run.definition.title}\nSchedule: ${run.scheduleId}\nScheduled for: ${new Date(run.scheduledFor).toISOString()}`,
          },
        ],
        fileDiff: [],
        finished: true,
      };
      return prepared;
    },
    materialize: (prepared) => materializePreparedSessionInput(manager, prepared),
    isDispatched: (prepared) => isPreparedSessionDispatched(manager, prepared),
    dispatch: async (prepared, run) => {
      if (workspace.contentMode !== 'e2ee' && isQuotaReservationCandidate(run))
        return args
          .dispatchQuotaSchedule(run, prepared)
          .then((result) => (result === 'discarded' ? result : undefined));
      await commitPreparedSessionDispatch(manager, prepared);
    },
    isFinished: async (run) => {
      const id = run.sessionId as SessionId;
      if (args.hasSessionWork(id)) return false;
      const record = await manager.repo.getDocMeta(getSessionRoomId(id));
      if (!record) return false;
      if (isLoroRepoDocDeleted(record)) return true;
      const meta = record.meta as SessionMeta;
      if (
        hasPendingUserTurnActivation(meta) ||
        (meta.messageQueueUpdatedAt ?? 0) > (meta.messageQueueCheckedAt ?? 0)
      )
        return false;
      const session = await manager.getOrCreateSessionDoc(id);
      const backend = await createSessionBackend(session, meta);
      if ((await backend.getMessageQueue()).length) return false;
      const [userRead, assistantRead] = await Promise.all([
        backend.readTurn(run.userTurnId),
        backend.readTurn(`assistant:${run.userTurnId}`),
      ]);
      const userTurn = userRead.state === 'ready' ? userRead.turn : undefined;
      const assistantTurn = assistantRead.state === 'ready' ? assistantRead.turn : undefined;
      return (
        !args.hasSessionWork(id) &&
        ((userTurn?.id === run.userTurnId &&
          ['handled', 'failed', 'canceled'].includes(userTurn.status ?? '')) ||
          (assistantTurn?.role === 'assistant' &&
            assistantTurn.userTurnId === run.userTurnId &&
            (assistantTurn.finished === true || typeof assistantTurn.endedAt === 'number')))
      );
    },
    publish: async (runtime) => {
      const key = scheduleRegistryKeys.runtime(runtime.scheduleId, auth.machineId);
      const prior = ScheduleRuntimeRowSchema.safeParse(registry.flock.get(key));
      // Keep the last accepted Session while updating queue/next-fire fields.
      const next = {
        ...runtime,
        lastDispatch:
          runtime.lastDispatch ??
          (prior.success && prior.data.activationId === runtime.activationId
            ? prior.data.lastDispatch
            : undefined),
      };
      if (
        next.nextScheduledAt !== undefined &&
        next.nextScheduledAt <= clock() + SCHEDULE_DUE_SOON_WINDOW_MS
      ) {
        dueSoonInPass = true;
      }
      if (
        prior.success &&
        canonicalScheduleJson({ ...prior.data, updatedAt: 0 }) ===
          canonicalScheduleJson({ ...next, updatedAt: 0 })
      )
        return;
      registry.flock.set(key, JSON.parse(JSON.stringify(next)));
      await manager.repo.flush();
    },
    // Do not log prompts, config values, credentials or provider exception text.
    onEvent: ({ runKey, ...event }) => {
      const run = runKey ? store.get(runKey) : undefined;
      args.logger.debug(
        `[schedules] ${JSON.stringify({
          workspaceId,
          ...event,
          runKeyHash: runKey?.slice(0, 12),
          activationId: run?.activationId,
          attempt: run?.attempts,
          scheduledFor: run?.scheduledFor ?? event.scheduledFor,
          latencyMs: run ? Math.max(0, clock() - run.scheduledFor) : undefined,
        })}`
      );
    },
    onError: () =>
      args.logger.warn(
        `[schedules] evaluation failed workspaceId=${workspaceId}; see Schedule runtime state`
      ),
  });

  const canReconcileCloudAlarms = (): boolean =>
    !args.localOnly &&
    isPlaintextWorkspace &&
    isWorkspaceServicePrincipalForWorkspace(auth.userId, workspaceId) &&
    Boolean(args.tonboHold?.isEnabled) &&
    !disposed;

  const callReconcileMutationWithTimeout = async (
    input: ReconcileMachineScheduleAlarmsInput,
    controller: AbortController
  ): Promise<void> => {
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        reconcileAlarms(input, { signal: controller.signal }),
        new Promise<never>((_resolve, reject) => {
          const onAbort = () => reject(new Error('Alarm reconcile aborted'));
          if (controller.signal.aborted) {
            onAbort();
            return;
          }
          controller.signal.addEventListener('abort', onAbort, { once: true });
          timeoutHandle = setTimeout(() => {
            controller.abort();
            reject(new Error(`Alarm reconcile timed out after ${reconcileTimeoutMs}ms`));
          }, reconcileTimeoutMs);
          timeoutHandle.unref?.();
        }),
      ]);
    } finally {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }
    }
  };

  const sendReconcileBatches = async (
    alarms: readonly CloudMachineScheduleAlarm[],
    startedAt: number,
    controller: AbortController
  ): Promise<void> => {
    if (alarms.length <= MAX_CLOUD_MACHINE_ALARMS_PER_BATCH) {
      await callReconcileMutationWithTimeout(
        {
          cliToken: auth.token,
          workspaceId,
          lodyMachineId: auth.machineId,
          alarms: [...alarms],
        },
        controller
      );
      return;
    }
    const generation = randomUUID();
    const totalChunks = Math.ceil(alarms.length / MAX_CLOUD_MACHINE_ALARMS_PER_BATCH);
    let dispatchedChunk = false;
    for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex += 1) {
      if (disposed || controller.signal.aborted) {
        if (dispatchedChunk) {
          lastReconciledAlarmHash = undefined;
        }
        throw new Error('Alarm reconcile aborted');
      }
      const start = chunkIndex * MAX_CLOUD_MACHINE_ALARMS_PER_BATCH;
      const chunk = alarms.slice(start, start + MAX_CLOUD_MACHINE_ALARMS_PER_BATCH);
      dispatchedChunk = true;
      try {
        await callReconcileMutationWithTimeout(
          {
            cliToken: auth.token,
            workspaceId,
            lodyMachineId: auth.machineId,
            alarms: chunk,
            batch: {
              generation,
              chunkIndex,
              totalChunks,
              startedAt,
            },
          },
          controller
        );
      } catch (error) {
        if (chunkIndex > 0 || dispatchedChunk) {
          lastReconciledAlarmHash = undefined;
        }
        throw error;
      }
    }
  };

  const runReconcileLoop = async (): Promise<void> => {
    while (canReconcileCloudAlarms() && pendingReconcileSnapshot) {
      if (clock() < reconcileCooldownUntilMs) {
        break;
      }
      const next = pendingReconcileSnapshot;
      pendingReconcileSnapshot = null;
      if (next.hash === lastReconciledAlarmHash) {
        continue;
      }
      const controller = new AbortController();
      reconcileAbortController = controller;
      try {
        await sendReconcileBatches(next.alarms, next.startedAt, controller);
        if (!disposed) {
          lastReconciledAlarmHash = next.hash;
          reconcileCooldownUntilMs = 0;
        }
      } catch (error) {
        if (disposed) {
          break;
        }
        if (!pendingReconcileSnapshot) {
          pendingReconcileSnapshot = next;
        }
        if (isMissingPublicFunctionError(error)) {
          reconcileCooldownUntilMs = clock() + reconcileMissingFnCooldownMs;
          args.logger.debug(
            '[schedules] Cloud machine alarm reconcile mutation unavailable; backing off before retry'
          );
        } else {
          reconcileCooldownUntilMs = clock() + reconcileCooldownMs;
          args.logger.warn('[schedules] Failed to reconcile cloud machine schedule alarms', error);
        }
        break;
      } finally {
        if (reconcileAbortController === controller) {
          reconcileAbortController = null;
        }
      }
    }
  };

  const scheduleCloudAlarmReconcile = (rows: readonly ScheduleRegistryRow[]): void => {
    if (!canReconcileCloudAlarms()) {
      return;
    }
    const alarms = collectEnabledTimedScheduleAlarms(rows, {
      userId: auth.userId,
      machineId: auth.machineId,
      managedCloudMachine: isManagedCloudMachine,
    });
    const snapshotHash = hashScheduleAlarmSnapshot(alarms);
    if (snapshotHash === lastReconciledAlarmHash && !reconcileInFlight) {
      pendingReconcileSnapshot = null;
      return;
    }
    pendingReconcileSnapshot = { hash: snapshotHash, alarms, startedAt: clock() };
    if (reconcileInFlight || clock() < reconcileCooldownUntilMs) {
      return;
    }
    reconcileInFlight = runReconcileLoop().finally(() => {
      reconcileInFlight = null;
    });
  };

  const pass = async (): Promise<void> => {
    if (disposed) return;
    dueSoonInPass = false;
    let syncedRows: readonly ScheduleRegistryRow[] | undefined;
    if (isReady() && !disabled) {
      const currentNow = clock();
      try {
        await repository.pruneExpiredMessages({
          now: currentNow,
          ownerId: auth.userId,
          machineId: auth.machineId,
          includeAllMachineOwners: isManagedCloudMachine,
        });
      } catch {
        args.logger.warn('[schedules] retention sweep failed; will retry');
      }
      const rows = await repository.list();
      syncedRows = rows;
      for (const entry of registry.flock.scan({ prefix: ['manual'] })) {
        const request = entry.value as unknown as {
          scheduleId: string;
          actorId: string;
          manualRunId: string;
          activationId: string;
          requestedAt: number;
        };
        if (
          !request ||
          entry.key.length !== 3 ||
          entry.key[1] !== request.scheduleId ||
          entry.key[2] !== request.manualRunId ||
          !/^[a-zA-Z0-9_-]{1,50}$/.test(request.manualRunId) ||
          !Number.isFinite(request.requestedAt) ||
          request.requestedAt > currentNow
        )
          continue;
        const row = rows.find(
          (r) =>
            r.scheduleId === request.scheduleId &&
            r.machineId === auth.machineId &&
            r.activationId === request.activationId &&
            (isManagedCloudMachine
              ? r.ownerId.length > 0 && request.actorId === r.ownerId
              : r.ownerId === auth.userId && request.actorId === auth.userId)
        );
        if (!row || currentNow - request.requestedAt > 24 * 60 * 60 * 1000) continue;
        const document = await repository.read(request.scheduleId);
        if (document && scheduleDefinitionFingerprint(document) === row.definitionFingerprint)
          store.planManual(
            workspaceId,
            document,
            row.definitionFingerprint,
            request.manualRunId,
            request.requestedAt
          );
      }
    }
    await engine.evaluate();
    if (dueSoonInPass && !disposed) {
      args.tonboHold?.markActivity('schedule-due-soon');
    }
    if (syncedRows && isReady() && !disabled && !disposed) {
      scheduleCloudAlarmReconcile(syncedRows);
    }
  };
  let evaluating: Promise<void> | undefined;
  let dirty = false;
  const evaluate = (): Promise<void> => {
    dirty = true;
    return (evaluating ??= (async () => {
      while (dirty) {
        if (disposed) break;
        dirty = false;
        await pass();
      }
    })().finally(() => {
      evaluating = undefined;
    }));
  };
  const wake = (): void => {
    void evaluate().catch(() => args.logger.warn('[schedules] wake failed'));
  };
  cleanups.push(registry.flock.subscribe(wake));

  // One short timer is also the wake-from-sleep clock check. No per-Schedule
  // timer survives a definition edit, and evaluation coalesces in the engine.
  const timer = setInterval(wake, 15_000);
  timer.unref();
  const registrySubscription = await registry.joinRoom();
  subscriptions.push(registrySubscription);
  if (!args.localOnly) {
    const binding = streamsRoomBinding(registrySubscription);
    cloudGate = createScheduleSyncGate(binding, wake, () =>
      args.logger.warn('[schedules] Registry synchronization pending')
    );
    cleanups.push(cloudGate.dispose);
  }
  wake();
  return {
    evaluate,
    flushReconcile: async () => {
      while (reconcileInFlight) {
        await reconcileInFlight;
      }
    },
    dispose: async () => {
      disposed = true;
      pendingReconcileSnapshot = null;
      reconcileAbortController?.abort();
      clearInterval(timer);
      for (const cleanup of cleanups) cleanup();
      for (const sub of subscriptions) sub.unsubscribe();
      await evaluating;
      await reconcileInFlight?.catch(() => undefined);
      await engine.stop();
      store.close();
    },
  };
}
