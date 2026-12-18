import { ScheduleRepository } from '@lody/shared/schedule-repository';
import {
  DEFAULT_SCHEDULE_DESTINATION,
  applyScheduleRecurrence,
  canonicalScheduleJson,
  getDeviceTimeZone,
  getMachineRoomId,
  getMachineFlockDocId,
  getMachineFlockLocalProjects,
  getScheduleRegistryFlockDocId,
  getScheduleRoomId,
  getServerNow,
  getSessionRoomId,
  isLoroRepoDocDeleted,
  isWorkspaceServicePrincipalForWorkspace,
  machineSupportsManagedCloudSchedules,
  machineSupportsScheduleAgentRoleProtocol,
  machineSupportsScheduleMcpProtocol,
  machineSupportsSchedulesProtocol,
  ScheduleRuntimeRowSchema,
  previewSchedule,
  readMachineFlockRowsFromFlock,
  ScheduleCommandSchema,
  ScheduleDefinitionSchema,
  ScheduledMessageSchema,
  ScheduleTombstoneSchema,
  ScheduleTriggerSchema,
  scheduleAgentHasRole,
  scheduleContentRevision,
  scheduleProposalRuleToRecurrence,
  scheduleProposalRuleToTrigger,
  scheduleRegistryKeys,
  validateSchedulePrompt,
  type AgentConfigId,
  type MachineId,
  type MachineMeta,
  type ScheduleCommand,
  type SessionId,
  type SessionMeta,
  type WorkspaceId,
} from '@lody/shared';
import { SYNC_CONFIRMATION_TIMEOUT_MS } from '@/lib/loro/timeout-utils';
import { ensureWorkspaceMetaSynced, type AuthContext } from '../command-runtime';
import type { LoroDocumentManager } from '../loro/doc';
import {
  canRequestMachineForCliToken,
  canUseMachineForCliToken,
  deleteScheduleAlarmForCliToken,
  upsertScheduleAlarmForCliToken,
  type WorkspaceSummary,
} from '../workspace';
import { createSessionBackend } from '@/session/session-backend';
import { readMergedAgentConfigById } from '../agent-config-machine-flock';
import { publishScheduleEditProposal, publishScheduleProposal } from './schedule-proposal';
import {
  destinationSessionProblem,
  scheduleDestinationSessionId,
} from './schedule-run-preparation';

const SYNC_CONFIRMATION = { timeoutMs: SYNC_CONFIRMATION_TIMEOUT_MS };

export type ScheduleCommandContext = {
  manager: LoroDocumentManager;
  workspace: WorkspaceSummary;
  auth: AuthContext;
  localOnly: boolean;
  requesterSessionId?: SessionId;
  authorizeMember?: (request: {
    ownerId: string;
    machineId?: string;
    localProjectId?: string;
  }) => Promise<boolean>;
};

const isPlaintextManagedCloudMachine = (
  machine: MachineMeta | undefined,
  workspaceId: WorkspaceId,
  localOnly: boolean,
  isPlaintextWorkspace: boolean
): boolean =>
  !localOnly &&
  isPlaintextWorkspace &&
  Boolean(
    machine?.ownerUserId &&
    isWorkspaceServicePrincipalForWorkspace(machine.ownerUserId, workspaceId)
  );

const saveMatchesCommittedReplay = (args: {
  previous: Awaited<ReturnType<ScheduleRepository['read']>>;
  draft: Extract<ScheduleCommand, { action: 'create' | 'edit' }>['draft'];
  actorId: string;
  requestId: string;
  create: boolean;
}): boolean => {
  const { previous, draft, actorId, requestId, create } = args;
  const prior = previous?.timeline.find((entry) => entry.id === requestId);
  if (!prior || !previous) return false;
  const parsedIncoming = {
    ...draft,
    title: draft.title.trim(),
    trigger: ScheduleTriggerSchema.parse(draft.trigger),
    ...(draft.mcpServerIds !== undefined
      ? { mcpServerIds: ScheduleDefinitionSchema.shape.mcpServerIds.parse(draft.mcpServerIds) }
      : {}),
    ...(draft.message ? { message: ScheduledMessageSchema.parse(draft.message) } : {}),
    destination: draft.destination ?? DEFAULT_SCHEDULE_DESTINATION,
  };
  const {
    title,
    machineId,
    trigger,
    misfirePolicy,
    overlapPolicy,
    agent,
    project,
    mcpServerIds,
    destination,
    retryPolicy,
  } = previous.definition;
  const previousDraft = {
    title,
    machineId,
    trigger,
    misfirePolicy,
    overlapPolicy,
    agent,
    project,
    mcpServerIds,
    destination,
    retryPolicy,
    prompt: previous.prompt,
    ...(previous.message ? { message: previous.message } : {}),
  };
  if (
    prior.actorId !== actorId ||
    previous.definition.ownerId !== actorId ||
    prior.kind !== (create ? 'created' : 'edited') ||
    canonicalScheduleJson(previousDraft) !== canonicalScheduleJson(parsedIncoming)
  ) {
    throw new Error('Idempotency key conflict');
  }
  return true;
};

const upsertManagedAlarmOrThrow = async (
  input: Parameters<typeof upsertScheduleAlarmForCliToken>[0]
): Promise<void> => {
  const result = await upsertScheduleAlarmForCliToken(input);
  if (!result?.synced) {
    throw new Error(
      result?.reason
        ? `Failed to sync cloud schedule alarm (${result.reason})`
        : 'Failed to sync cloud schedule alarm'
    );
  }
};

export function assertScheduleCommandAllowed(
  command: ScheduleCommand,
  requesterSessionId?: SessionId
) {
  if (
    requesterSessionId &&
    !['list', 'show', 'pause', 'propose', 'propose_edit'].includes(command.action)
  )
    throw new Error('Schedule enablement requires a human action');
}

/** Same domain operations for human CLI and the bounded MCP surface, on either transport. */
export async function executeScheduleCommand(
  context: ScheduleCommandContext,
  input: ScheduleCommand
): Promise<unknown> {
  const command = ScheduleCommandSchema.parse(input);
  assertScheduleCommandAllowed(command, context.requesterSessionId);
  const { manager, auth, localOnly, requesterSessionId } = context;
  const workspaceId = context.workspace.id as WorkspaceId;
  const repository = new ScheduleRepository(manager.repo, workspaceId, {
    protectedContent: context.workspace.contentMode === 'e2ee',
    signDeclaration: (document, manualRunKey) =>
      manager.signScheduleDeclaration(document, manualRunKey),
  });
  const sync = async (room: string) => {
    if (!localOnly) await manager.syncDocOrThrow(room, { reason: 'schedule:command' });
  };
  const isPlaintextWorkspace =
    (context.workspace.contentMode === undefined ||
      context.workspace.contentMode === 'plaintext') &&
    context.workspace.genesisHash === undefined;
  const isManagedCloudDaemon =
    !localOnly &&
    isPlaintextWorkspace &&
    isWorkspaceServicePrincipalForWorkspace(auth.userId, workspaceId);
  let effectiveUserId = auth.userId;
  const verifyCloudMachineMember = async (
    targetMachineId: string,
    ownerId: string,
    mode: 'daemon_for_requester' | 'requester_token',
    localProjectId?: string
  ): Promise<boolean> => {
    if (context.authorizeMember) {
      return await context.authorizeMember({
        ownerId,
        machineId: targetMachineId,
        ...(localProjectId !== undefined ? { localProjectId } : {}),
      });
    }
    const verdict =
      mode === 'daemon_for_requester'
        ? await canUseMachineForCliToken({
            token: auth.token,
            workspaceId,
            machineId: targetMachineId,
            requesterUserId: ownerId,
            ...(localProjectId !== undefined ? { localProjectId } : {}),
          })
        : await canRequestMachineForCliToken({
            token: auth.token,
            workspaceId,
            machineId: targetMachineId,
            requesterUserId: ownerId,
            ...(localProjectId !== undefined ? { localProjectId } : {}),
          });
    return verdict.allowed;
  };
  if (requesterSessionId) {
    if (!localOnly) await ensureWorkspaceMetaSynced(manager, 'schedule:requester');
    const record = await manager.repo.getDocMeta(getSessionRoomId(requesterSessionId));
    const meta = record?.meta as SessionMeta | undefined;
    if (!meta || isLoroRepoDocDeleted(record!) || meta.machineId !== auth.machineId)
      throw new Error('Schedule tools require the invoking Session owner');
    if (isManagedCloudDaemon) {
      if (!meta.userId || isWorkspaceServicePrincipalForWorkspace(meta.userId, workspaceId))
        throw new Error('Schedule tools require the invoking Session owner');
      if (!(await verifyCloudMachineMember(auth.machineId, meta.userId, 'daemon_for_requester')))
        throw new Error('Schedule tools require a current workspace member');
      effectiveUserId = meta.userId;
    } else if (meta.userId !== auth.userId) {
      throw new Error('Schedule tools require the invoking Session owner');
    }
    // Proposal and pause notices are idempotent by entry id; read them from a
    // synced Session so a repeated call sees the notice it already published.
    const session = await manager.getOrCreateSessionDoc(requesterSessionId);
    await sync(session.roomId);
  }
  const registry = await manager.repo.openFlockDoc(getScheduleRegistryFlockDocId(workspaceId));
  if (!localOnly) await registry.syncOnce();
  if (command.action === 'list') {
    const rows = (await repository.list()).filter(
      (row) => !command.query || row.title.toLowerCase().includes(command.query.toLowerCase())
    );
    rows.sort((a, b) => a.scheduleId.localeCompare(b.scheduleId));
    const offset = command.offset ?? 0;
    const nextOffset = offset + command.limit;
    return {
      schedules: rows.slice(offset, nextOffset),
      matched: rows.length,
      nextOffset: nextOffset < rows.length ? nextOffset : undefined,
    };
  }
  const proposalChannel = async (sessionId: SessionId) => {
    const session = await manager.getOrCreateSessionDoc(sessionId);
    const sessionRecord = await manager.repo.getDocMeta(getSessionRoomId(sessionId));
    const sessionMeta = sessionRecord?.meta as SessionMeta | undefined;
    const backend = await createSessionBackend(session, sessionMeta);
    const actorConfig = sessionMeta?.agentConfigId
      ? await readMergedAgentConfigById(
          manager.repo,
          workspaceId,
          auth.machineId as MachineId,
          sessionMeta.agentConfigId as AgentConfigId
        ).catch(() => undefined)
      : undefined;
    return {
      backend,
      actor: {
        ...(sessionMeta?.agentConfigId ? { agentConfigId: sessionMeta.agentConfigId } : {}),
        ...(actorConfig?.config?.name ? { name: actorConfig.config.name } : {}),
      },
      confirm: async () => {
        await manager.repo.flush();
        if (
          !localOnly &&
          (!(await backend.waitUntilSynced(SYNC_CONFIRMATION)) ||
            !(await session.waitUntilSynced(SYNC_CONFIRMATION)))
        )
          throw new Error('Proposal saved locally; sync pending. Retry with the same requestId.');
      },
    };
  };
  if (command.action === 'propose') {
    if (!requesterSessionId) throw new Error('A proposal requires an invoking Session');
    // The rule must already be a schedule the editor could show, so a card the
    // person confirms cannot fail validation afterwards.
    scheduleProposalRuleToTrigger(command.rule, getServerNow());
    validateSchedulePrompt(command.prompt);
    const channel = await proposalChannel(requesterSessionId);
    const outcome = await publishScheduleProposal(
      channel.backend,
      {
        proposalId: command.requestId,
        title: command.title,
        prompt: command.prompt,
        rule: command.rule,
        ...(command.destination ? { destination: command.destination } : {}),
        ...(command.target ? { target: command.target } : {}),
      },
      channel.actor
    );
    await channel.confirm();
    return { ok: true, requestId: command.requestId, enabled: false, ...outcome };
  }
  const id = command.scheduleId;
  if (command.action !== 'create' || (await repository.list()).some((row) => row.scheduleId === id))
    await sync(getScheduleRoomId(id));
  if (command.action === 'show') {
    if (!(await repository.list()).some((row) => row.scheduleId === id))
      throw new Error('Schedule not found');
    const document = await repository.read(id);
    if (!document) throw new Error('Schedule not found');
    const runtimes = [...registry.flock.scan({ prefix: ['runtime', id] })].flatMap((row) => {
      const parsed = ScheduleRuntimeRowSchema.safeParse(row.value);
      return parsed.success ? [parsed.data] : [];
    });
    return {
      runtimes,
      schedule: {
        ...document,
        timeline: document.timeline.slice(-20),
      },
      truncated: {
        promptCharsOmitted: 0,
        timelineEntriesOmitted: Math.max(0, document.timeline.length - 20),
      },
      next: previewSchedule(
        document.definition.trigger,
        document.definition.activeFrom,
        getServerNow()
      ),
    };
  }
  if (command.action === 'propose_edit') {
    if (!requesterSessionId) throw new Error('A proposal requires an invoking Session');
    const { patch } = command;
    const now = getServerNow();
    if (patch.rule) scheduleProposalRuleToTrigger(patch.rule, now);
    if (patch.prompt !== undefined) validateSchedulePrompt(patch.prompt);
    const channel = await proposalChannel(requesterSessionId);
    const outcome = await publishScheduleEditProposal(
      channel.backend,
      { proposalId: command.requestId, scheduleId: id, patch },
      async () => {
        const document = await repository.owned(id, effectiveUserId);
        if (document.message) throw new Error('A scheduled message has its own editor');
        const targetMachineRecord = await manager.repo.getDocMeta(
          getMachineRoomId(document.definition.machineId as MachineId)
        );
        const machineTimeZone =
          (targetMachineRecord?.meta as MachineMeta | undefined)?.timeZone ?? getDeviceTimeZone();
        const ruleUnchanged = !patch.rule
          ? true
          : patch.rule.kind === 'manual'
            ? document.definition.trigger.kind === 'manual'
            : applyScheduleRecurrence(
                scheduleProposalRuleToRecurrence(patch.rule, machineTimeZone)!,
                now,
                document.definition.trigger
              ) === document.definition.trigger;
        if (
          ruleUnchanged &&
          (patch.title ?? document.definition.title) === document.definition.title &&
          (patch.prompt ?? document.prompt) === document.prompt
        )
          throw new Error('The proposal changes nothing');
        return {
          title: document.definition.title,
          baseActivityId: scheduleContentRevision(document),
        };
      },
      channel.actor
    );
    await channel.confirm();
    return { ok: true, requestId: command.requestId, scheduleId: id, ...outcome };
  }
  const existingDocument = command.action === 'create' ? undefined : await repository.read(id);
  const machineId =
    command.action === 'create' || command.action === 'edit'
      ? command.draft.machineId
      : existingDocument?.definition.machineId;
  if (!machineId) throw new Error('Schedule not found');
  const machineRecord = await manager.repo.getDocMeta(getMachineRoomId(machineId as MachineId));
  const machine = machineRecord?.meta as MachineMeta | undefined;
  const isManagedCloudTarget = isPlaintextManagedCloudMachine(
    machine,
    workspaceId,
    localOnly,
    isPlaintextWorkspace
  );
  const needsTarget = command.action !== 'pause' && command.action !== 'delete';
  if (needsTarget) {
    if (!machine || isLoroRepoDocDeleted(machineRecord!))
      throw new Error('Schedules can run only on a machine owned by the creator');
    if (isManagedCloudTarget) {
      if (isWorkspaceServicePrincipalForWorkspace(effectiveUserId, workspaceId))
        throw new Error('Schedules must belong to a workspace member');
      const localProjectId =
        command.action === 'create' || command.action === 'edit'
          ? command.draft.project?.kind === 'local'
            ? command.draft.project.localProjectId
            : undefined
          : existingDocument?.definition.project?.kind === 'local'
            ? existingDocument.definition.project.localProjectId
            : undefined;
      if (
        !(await verifyCloudMachineMember(
          machine.id,
          effectiveUserId,
          isManagedCloudDaemon ? 'daemon_for_requester' : 'requester_token',
          localProjectId
        ))
      )
        throw new Error('Schedules can run only for an authorized workspace member');
    } else if (machine.ownerUserId !== effectiveUserId) {
      throw new Error('Schedules can run only on a machine owned by the creator');
    }
  }
  if (needsTarget && !machineSupportsSchedulesProtocol(machine))
    throw new Error('Update the target machine CLI to manage schedules');
  if (needsTarget && isManagedCloudTarget && !machineSupportsManagedCloudSchedules(machine))
    throw new Error('Update the target machine CLI to manage cloud schedules');
  const needsScheduleMcp =
    command.action === 'create' || command.action === 'edit'
      ? command.draft.mcpServerIds !== undefined
      : existingDocument?.definition.mcpServerIds !== undefined;
  if (needsTarget && needsScheduleMcp && !machineSupportsScheduleMcpProtocol(machine))
    throw new Error('Update the target machine CLI to configure MCP servers for schedules');
  const needsScheduleAgentRole =
    command.action === 'create' || command.action === 'edit'
      ? scheduleAgentHasRole(command.draft.agent)
      : existingDocument
        ? scheduleAgentHasRole(existingDocument.definition.agent)
        : false;
  if (needsTarget && needsScheduleAgentRole && !machineSupportsScheduleAgentRoleProtocol(machine))
    throw new Error('Update the target machine CLI to use Agent Roles for schedules');
  const now = getServerNow();
  if (command.action === 'create' || command.action === 'edit') {
    if (!machine) throw new Error('Target machine is unavailable');
    const { resolveTurnDispatchConfig, validateSessionCreateOptions } =
      await import('@/commands/session');
    const draft = command.draft;
    const configId = draft.agent.agentConfigId as AgentConfigId;
    const agent = await readMergedAgentConfigById(manager.repo, workspaceId, machine.id, configId);
    if (!agent.config || agent.config.machineId !== machine.id)
      throw new Error('Selected Agent is unavailable on the target machine');
    if (draft.project?.kind === 'local') {
      const flock = await manager.repo.openFlockDoc(getMachineFlockDocId(workspaceId, machine.id));
      const projects = getMachineFlockLocalProjects(
        readMachineFlockRowsFromFlock(flock.flock, { families: ['localProject'] })
      );
      if (!projects[draft.project.localProjectId])
        throw new Error('Choose a Project on the target machine');
    }
    const destination = draft.destination ?? DEFAULT_SCHEDULE_DESTINATION;
    const destinationSessionId = scheduleDestinationSessionId(id, destination);
    if (destinationSessionId) {
      // A shared chat carries its own workspace; a schedule sending into one
      // must not also claim a project of its own.
      if (draft.project) throw new Error('A schedule that sends into a chat has no project');
      await sync(getSessionRoomId(destinationSessionId));
      const sessionRecord = await manager.repo.getDocMeta(getSessionRoomId(destinationSessionId));
      const problem = destinationSessionProblem({
        destination,
        session: !sessionRecord?.meta
          ? { kind: 'absent' }
          : isLoroRepoDocDeleted(sessionRecord)
            ? { kind: 'deleted' }
            : { kind: 'present', meta: sessionRecord.meta as SessionMeta },
        userId: effectiveUserId,
        machineId: machine.id,
        agentConfigId: configId,
      });
      if (problem)
        throw new Error(
          destination.kind === 'existing_session'
            ? 'Choose one of your own chats on the target machine, driven by the same Agent'
            : 'This schedule’s chat uses a different Agent; start a new chat to change it'
        );
    }
    if (!localOnly) {
      const { buildProjectOptions } = await import('./schedule-project-options');
      await validateSessionCreateOptions({
        auth,
        workspace: context.workspace,
        manager,
        options: {
          machine: machine.id,
          agentConfig: configId,
          ...buildProjectOptions(draft.project),
        },
        dispatchConfig: {
          ...resolveTurnDispatchConfig({}),
          ...(draft.agent.memory ? { memory: draft.agent.memory } : {}),
          ...(draft.agent.modeId ? { modeId: draft.agent.modeId } : {}),
          ...(draft.agent.modelId ? { modelId: draft.agent.modelId } : {}),
          ...(draft.agent.configOptionValues
            ? { configOptionValues: draft.agent.configOptionValues }
            : {}),
          ...(draft.mcpServerIds !== undefined ? { mcpServerIds: draft.mcpServerIds } : {}),
        },
        skipMachineAvailabilityCheck: true,
      });
    }
    const previous =
      command.action === 'create'
        ? await repository.read(id)
        : await repository.owned(id, effectiveUserId);
    if (previous?.message && !draft.message)
      throw new Error('A scheduled message cannot lose its payload');
    const isReplay = saveMatchesCommittedReplay({
      previous,
      draft,
      actorId: effectiveUserId,
      requestId: command.requestId,
      create: command.action === 'create',
    });
    if (command.action === 'create' && previous && !isReplay)
      throw new Error('Schedule id already exists');

    let wasManagedCloudSource = false;
    if (command.action === 'edit' && previous) {
      if (previous.definition.machineId === machine.id) {
        wasManagedCloudSource = isManagedCloudTarget;
      } else {
        const previousMachineRecord = await manager.repo.getDocMeta(
          getMachineRoomId(previous.definition.machineId as MachineId)
        );
        wasManagedCloudSource = isPlaintextManagedCloudMachine(
          previousMachineRecord?.meta as MachineMeta | undefined,
          workspaceId,
          localOnly,
          isPlaintextWorkspace
        );
      }
    }

    const oldAlarm =
      previous && wasManagedCloudSource
        ? {
            cliToken: auth.token,
            workspaceId,
            lodyMachineId: previous.definition.machineId,
            scheduleId: id,
            enabled: previous.definition.enabled,
            trigger: previous.definition.trigger,
            activeFrom: previous.definition.activeFrom,
          }
        : undefined;
    let targetUpserted = false;
    let sourceDeleted = false;
    if (!isReplay && !requesterSessionId && (isManagedCloudTarget || wasManagedCloudSource)) {
      const parsedTrigger = ScheduleTriggerSchema.parse(draft.trigger);
      const parsedMessage = draft.message ? ScheduledMessageSchema.parse(draft.message) : undefined;
      const activeFrom =
        parsedMessage && parsedTrigger.kind === 'once' ? Date.parse(parsedTrigger.at) : now;
      if (isManagedCloudTarget) {
        await upsertManagedAlarmOrThrow({
          cliToken: auth.token,
          workspaceId,
          lodyMachineId: machine.id,
          scheduleId: id,
          enabled: previous?.definition.enabled ?? true,
          trigger: parsedTrigger,
          activeFrom,
        });
        targetUpserted = true;
      }
      if (oldAlarm && oldAlarm.lodyMachineId !== machine.id) {
        try {
          await deleteScheduleAlarmForCliToken({
            cliToken: auth.token,
            workspaceId,
            lodyMachineId: oldAlarm.lodyMachineId,
            scheduleId: id,
          });
          sourceDeleted = true;
        } catch (error) {
          if (targetUpserted) {
            await deleteScheduleAlarmForCliToken({
              cliToken: auth.token,
              workspaceId,
              lodyMachineId: machine.id,
              scheduleId: id,
            }).catch(() => undefined);
          }
          throw error;
        }
      }
    }
    try {
      await repository.save({
        scheduleId: id,
        draft,
        actorId: effectiveUserId,
        now,
        activationId: command.requestId,
        activityId: command.requestId,
        create: command.action === 'create',
      });
    } catch (error) {
      const rollbacks: Promise<unknown>[] = [];
      if (targetUpserted) {
        if (oldAlarm && oldAlarm.lodyMachineId === machine.id) {
          rollbacks.push(upsertScheduleAlarmForCliToken(oldAlarm).catch(() => undefined));
        } else {
          rollbacks.push(
            deleteScheduleAlarmForCliToken({
              cliToken: auth.token,
              workspaceId,
              lodyMachineId: machine.id,
              scheduleId: id,
            }).catch(() => undefined)
          );
        }
      }
      if (sourceDeleted && oldAlarm) {
        rollbacks.push(upsertScheduleAlarmForCliToken(oldAlarm).catch(() => undefined));
      }
      await Promise.all(rollbacks);
      throw error;
    }
  } else if (command.action === 'pause' || command.action === 'resume') {
    const current = await repository.owned(id, effectiveUserId);
    if (
      requesterSessionId &&
      command.action === 'pause' &&
      (isManagedCloudTarget || (isManagedCloudDaemon && machineId === auth.machineId))
    ) {
      throw new Error(
        'Pausing a Cloud Machine schedule requires human confirmation in the app or CLI so the cloud wake alarm stays in sync'
      );
    }
    const enabled = command.action === 'resume';
    const kind = enabled ? 'resumed' : 'paused';
    const prior = current.timeline.find((entry) => entry.id === command.requestId);
    if (
      prior &&
      (prior.kind !== kind ||
        prior.actorId !== effectiveUserId ||
        prior.requesterSessionId !== requesterSessionId)
    )
      throw new Error('Idempotency key conflict');
    const previousAlarm = {
      cliToken: auth.token,
      workspaceId,
      lodyMachineId: machine?.id ?? current.definition.machineId,
      scheduleId: id,
      enabled: current.definition.enabled,
      trigger: current.definition.trigger,
      activeFrom: current.definition.activeFrom,
    };
    let alarmSynced = false;
    if (!prior && !requesterSessionId && isManagedCloudTarget && machine) {
      await upsertManagedAlarmOrThrow({
        cliToken: auth.token,
        workspaceId,
        lodyMachineId: machine.id,
        scheduleId: id,
        enabled,
        trigger: current.definition.trigger,
        activeFrom: enabled ? now : current.definition.activeFrom,
      });
      alarmSynced = true;
    }
    try {
      await repository.setEnabled({
        scheduleId: id,
        enabled,
        actorId: effectiveUserId,
        now,
        activationId: command.requestId,
        requestId: command.requestId,
        requesterSessionId,
      });
    } catch (error) {
      if (alarmSynced) {
        await upsertScheduleAlarmForCliToken(previousAlarm).catch(() => undefined);
      }
      throw error;
    }
  } else if (command.action === 'run')
    await repository.requestRun({
      scheduleId: id,
      actorId: effectiveUserId,
      manualRunId: command.requestId,
      now,
    });
  else {
    const tombstone = ScheduleTombstoneSchema.safeParse(
      registry.flock.get(scheduleRegistryKeys.tombstone(id))
    );
    if (tombstone.success) {
      if (tombstone.data.actorId !== effectiveUserId)
        throw new Error('Only the Schedule owner can delete it');
      await repository.delete(id, effectiveUserId, now);
    } else {
      const current = await repository.owned(id, effectiveUserId);
      let alarmDeleted = false;
      if (!requesterSessionId && isManagedCloudTarget && machine) {
        await deleteScheduleAlarmForCliToken({
          cliToken: auth.token,
          workspaceId,
          lodyMachineId: machine.id,
          scheduleId: id,
        });
        alarmDeleted = true;
      }
      try {
        await repository.delete(id, effectiveUserId, now);
      } catch (error) {
        if (alarmDeleted && machine) {
          await upsertScheduleAlarmForCliToken({
            cliToken: auth.token,
            workspaceId,
            lodyMachineId: machine.id,
            scheduleId: id,
            enabled: current.definition.enabled,
            trigger: current.definition.trigger,
            activeFrom: current.definition.activeFrom,
          }).catch(() => undefined);
        }
        throw error;
      }
    }
  }
  if (!localOnly) {
    await (await manager.repo.openPersistedDoc(getScheduleRoomId(id))).syncOnce();
    await registry.syncOnce();
  }
  if (command.action === 'pause' && requesterSessionId) {
    const session = await manager.getOrCreateSessionDoc(requesterSessionId);
    const sessionRecord = await manager.repo.getDocMeta(getSessionRoomId(requesterSessionId));
    const backend = await createSessionBackend(
      session,
      sessionRecord?.meta as SessionMeta | undefined
    );
    const entryId = `schedule-paused-${command.requestId}`;
    const title = (await repository.read(id))?.definition.title ?? id;
    const existing = await backend.readTurn(entryId);
    if (existing.state !== 'ready')
      await backend.appendHistoryTurn({
        id: entryId,
        role: 'system',
        timestamp: new Date(now).toISOString(),
        items: [
          {
            type: 'text',
            text: `Paused scheduled task: ${title}. Future runs stop after the owner machine syncs. Already running Sessions continue.`,
          },
        ],
        fileDiff: [],
        finished: true,
      });
    await manager.repo.flush();
    if (
      !localOnly &&
      (!(await backend.waitUntilSynced(SYNC_CONFIRMATION)) ||
        !(await session.waitUntilSynced(SYNC_CONFIRMATION)))
    )
      throw new Error('Pause saved; notification sync pending. Retry with the same requestId.');
  }
  return { ok: true, scheduleId: id };
}
