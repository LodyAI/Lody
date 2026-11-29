import { ScheduleRepository } from '@lody/shared/schedule-repository';
import {
  DEFAULT_SCHEDULE_DESTINATION,
  applyScheduleRecurrence,
  getDeviceTimeZone,
  getMachineRoomId,
  getMachineFlockDocId,
  getMachineFlockLocalProjects,
  getScheduleRegistryFlockDocId,
  getScheduleRoomId,
  getServerNow,
  getSessionRoomId,
  getWorkspaceFlockDocId,
  isLoroRepoDocDeleted,
  isMachineDocRoomId,
  listWorkspaceAgentRoles,
  machineSupportsSchedulesProtocol,
  ScheduleRuntimeRowSchema,
  previewSchedule,
  readMachineFlockRowsFromFlock,
  readWorkspaceFlockRowsFromFlock,
  ScheduleCommandSchema,
  scheduleContentRevision,
  scheduleProposalRuleToRecurrence,
  scheduleProposalRuleToTrigger,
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
import {
  ensureWorkspaceMetaSynced,
  listAliveDocMetas,
  listAliveSessionMetas,
  WorkspaceSyncUnavailableError,
  type AuthContext,
} from '../command-runtime';
import { getDaemonWorkspace } from '../session-command-environment';
import { LodyOperationStoreError } from '@/orchestration/operation-store';
import type { LoroDocumentManager } from '../loro/doc';
import { waitForMcpDefaultCatalog } from '../workspace-mcp-store';
import type { WorkspaceSummary } from '../workspace';
import { createSessionBackend } from '@/session/session-backend';
import { listMergedAgentConfigs, readMergedAgentConfigById } from '../agent-config-machine-flock';
import {
  createMcpSessionResolver,
  createSessionTurnMentionLookup,
  formatAgentConfigNotFoundMessage,
  formatDidYouMeanSuffix,
  formatLocalProjectNotFoundMessage,
  formatMachineNotFoundMessage,
  resolveMcpAgentConfigSelection,
  resolveMcpAgentRoleSelection,
  resolveMcpLocalProjectSelection,
  resolveMcpMachineSelection,
} from '@/mcp/entity-selector';
import {
  publishScheduleEditProposal,
  publishScheduleProposal,
  type ScheduleProposalDraft,
} from './schedule-proposal';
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
  invokingUserId?: string;
  invokingSourceTurnId?: string;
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

export async function executeScheduleCommand(
  context: ScheduleCommandContext,
  input: ScheduleCommand
): Promise<unknown> {
  const command = ScheduleCommandSchema.parse(input);
  assertScheduleCommandAllowed(command, context.requesterSessionId);
  const { manager, auth, localOnly, requesterSessionId } = context;
  let effectiveInvokingUserId = context.invokingUserId;
  let effectiveSourceTurnId = context.invokingSourceTurnId;
  if (requesterSessionId && effectiveInvokingUserId === undefined) {
    const daemon = getDaemonWorkspace();
    if (daemon) {
      const active = daemon.readInvocation(requesterSessionId);
      if (!active.active) {
        throw new LodyOperationStoreError(
          'INVOKING_TURN_NOT_FOUND',
          'The exact Turn driving this MCP invocation is no longer active.',
          false
        );
      }
      const trimmedUser = active.requesterUserId?.trim();
      if (!trimmedUser) {
        throw new LodyOperationStoreError(
          'INVOKING_USER_UNAVAILABLE',
          `The driving Turn ${active.sourceTurnId} has no authenticated human identity.`,
          false
        );
      }
      effectiveInvokingUserId = trimmedUser;
      effectiveSourceTurnId = active.sourceTurnId;
    }
  }
  const workspaceId = context.workspace.id as WorkspaceId;
  const repository = new ScheduleRepository(manager.repo, workspaceId, {
    protectedContent: context.workspace.contentMode === 'e2ee',
    signDeclaration: (document, manualRunKey) =>
      manager.signScheduleDeclaration(document, manualRunKey),
  });
  const sync = async (room: string) => {
    if (!localOnly) await manager.syncDocOrThrow(room, { reason: 'schedule:command' });
  };
  if (requesterSessionId) {
    if (effectiveInvokingUserId !== undefined && effectiveInvokingUserId !== auth.userId) {
      throw new Error('Schedule tools require the invoking Session owner');
    }
    if (!localOnly) await ensureWorkspaceMetaSynced(manager, 'schedule:requester');
    const record = await manager.repo.getDocMeta(getSessionRoomId(requesterSessionId));
    const meta = record?.meta as SessionMeta | undefined;
    if (
      !meta ||
      isLoroRepoDocDeleted(record!) ||
      meta.userId !== auth.userId ||
      meta.machineId !== auth.machineId
    )
      throw new Error('Schedule tools require the invoking Session owner');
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
    const canonicalizeProposalDraft = async (
      draft: ScheduleProposalDraft
    ): Promise<ScheduleProposalDraft> => {
      if (!draft.target && draft.destination?.kind !== 'existing_session') return draft;
      const requesterRecord = await manager.repo.getDocMeta(getSessionRoomId(requesterSessionId));
      const requesterMeta = requesterRecord?.meta as SessionMeta | undefined;
      const turnMentions = createSessionTurnMentionLookup(
        manager,
        requesterSessionId,
        effectiveSourceTurnId ?? requesterMeta?.processingUserMsgId
      );
      const syncScheduleFlockDoc = async (docId: string, kind: 'workspace' | 'machine') => {
        if (!localOnly) {
          const syncFlock = (
            manager as {
              syncFlockDocOrThrow?: (
                id: string,
                opts: { reason: string; requireRemoteConfirmation: boolean }
              ) => Promise<void>;
            }
          ).syncFlockDocOrThrow;
          if (typeof syncFlock === 'function') {
            try {
              await syncFlock.call(manager, docId, {
                reason: `schedule:proposal:${kind}`,
                requireRemoteConfirmation: true,
              });
            } catch (cause) {
              throw new WorkspaceSyncUnavailableError({
                message: `Schedule ${kind} catalog synchronization is unavailable; retry with the same requestId.`,
                cause,
              });
            }
            return;
          }
          const handle = await manager.repo.openFlockDoc(docId);
          await handle.syncOnce();
          return;
        }
        const baselineReady = (
          manager as {
            catalogBaselineReady?: (id: string, timeoutMs: number) => Promise<boolean>;
            hasPersistedWorkspaceCatalog?: () => boolean;
          }
        ).catalogBaselineReady;
        if (typeof baselineReady === 'function') {
          if (kind === 'workspace') {
            await waitForMcpDefaultCatalog(
              manager as Parameters<typeof waitForMcpDefaultCatalog>[0],
              workspaceId
            );
          } else if (!(await baselineReady.call(manager, docId, 1_000))) {
            throw new WorkspaceSyncUnavailableError({
              message:
                'Schedule target machine catalog is still syncing; retry with the same requestId.',
            });
          }
        }
      };

      const allMachines = await listAliveDocMetas<MachineMeta>(manager, isMachineDocRoomId)
        .then((rows) => rows.map((row) => row.meta))
        .catch(() => []);
      const ownedMachines = allMachines.filter((machine) => machine.ownerUserId === auth.userId);
      const listAliveSessions = () =>
        listAliveSessionMetas(manager)
          .then((rows) => rows.map((r) => r.meta))
          .catch(() => []);

      let destination = draft.destination;
      if (destination?.kind === 'existing_session') {
        const sessionResolver = createMcpSessionResolver({
          manager,
          workspaceId,
          currentSessionId: requesterSessionId,
          readSessionMeta: async (id) => {
            const rec = await manager.repo.getDocMeta(getSessionRoomId(id));
            return rec?.meta &&
              !isLoroRepoDocDeleted(rec) &&
              (rec.meta as SessionMeta).userId === auth.userId
              ? (rec.meta as SessionMeta)
              : undefined;
          },
          listAliveSessions,
          turnMentions,
          canSuggestSession: (meta) => meta.userId === auth.userId,
        });
        const resolvedSessionId = await sessionResolver.resolve(destination.sessionId);
        const foundSession = await manager.repo.getDocMeta(getSessionRoomId(resolvedSessionId));
        if (
          !foundSession?.meta ||
          isLoroRepoDocDeleted(foundSession) ||
          (foundSession.meta as SessionMeta).userId !== auth.userId
        ) {
          throw await sessionResolver.buildNotFoundError(
            destination.sessionId,
            'Destination Session not found'
          );
        }
        destination = { kind: 'existing_session', sessionId: resolvedSessionId };
      }

      const isOwnedScheduleMachine = (mId: string): boolean =>
        ownedMachines.some((machine) => machine.id === mId) ||
        (allMachines.length === 0 && mId === auth.machineId);

      let target = draft.target ? { ...draft.target } : undefined;
      if (target?.machineId) {
        if (!isOwnedScheduleMachine(target.machineId)) {
          const resolvedMachine = resolveMcpMachineSelection(target.machineId, ownedMachines);
          if (!resolvedMachine) {
            throw new Error(formatMachineNotFoundMessage(target.machineId, ownedMachines));
          }
          target.machineId = resolvedMachine.id;
        }
      }

      let resolvedRoleMachineId: MachineId | undefined;
      if (target?.agentRoleId) {
        const wsFlockDocId = getWorkspaceFlockDocId(workspaceId);
        await syncScheduleFlockDoc(wsFlockDocId, 'workspace');
        const flock = await manager.repo.openFlockDoc(wsFlockDocId);
        const roles = listWorkspaceAgentRoles(readWorkspaceFlockRowsFromFlock(flock.flock));
        try {
          const roleSelection = await resolveMcpAgentRoleSelection({
            agentRoleSelector: target.agentRoleId,
            ...(target.machineId ? { agentRoleMachineSelector: target.machineId } : {}),
            roleCatalog: new Map(roles.map((role) => [role.id, role])),
            requesterUserId: auth.userId,
            machines: ownedMachines,
            canAccessMachine: isOwnedScheduleMachine,
            turnMentions,
          });
          target.agentRoleId = roleSelection.role.id;
          resolvedRoleMachineId = (roleSelection.explicitOrImpliedMachineId ??
            roleSelection.boundRole.machineId) as MachineId;
          if (!target.machineId && roleSelection.explicitOrImpliedMachineId) {
            target.machineId = roleSelection.explicitOrImpliedMachineId;
          }
        } catch (error) {
          const code = (error as { code?: string }).code;
          if (code === 'AGENT_ROLE_MACHINE_REQUIRED' && requesterMeta?.machineId) {
            const fallback = await resolveMcpAgentRoleSelection({
              agentRoleSelector: target.agentRoleId,
              agentRoleMachineSelector: requesterMeta.machineId,
              roleCatalog: new Map(roles.map((role) => [role.id, role])),
              requesterUserId: auth.userId,
              machines: ownedMachines,
              canAccessMachine: isOwnedScheduleMachine,
              turnMentions,
            });
            target.agentRoleId = fallback.role.id;
            resolvedRoleMachineId = (fallback.explicitOrImpliedMachineId ??
              fallback.boundRole.machineId) as MachineId;
          } else {
            throw error;
          }
        }
        if (resolvedRoleMachineId && !isOwnedScheduleMachine(resolvedRoleMachineId)) {
          const callerSelector = draft.target?.machineId ?? draft.target?.agentRoleId ?? 'target';
          const hints = draft.target?.machineId
            ? formatDidYouMeanSuffix(
                draft.target.machineId,
                ownedMachines.map((machine) => ({ id: machine.id, name: machine.name }))
              )
            : '';
          throw new Error(
            `Schedule target machine for ${callerSelector} is not owned by the current user.${hints}`
          );
        }
      }

      const effectiveTargetMachineId = (target?.machineId ?? resolvedRoleMachineId) as
        | MachineId
        | undefined;
      const rawCandidateMachineIds = effectiveTargetMachineId
        ? [effectiveTargetMachineId]
        : requesterMeta?.machineId
          ? [requesterMeta.machineId]
          : ownedMachines.map((m) => m.id);
      const candidateMachineIds = rawCandidateMachineIds.filter((mId) =>
        isOwnedScheduleMachine(mId)
      );

      if (target?.agentConfigId) {
        if (candidateMachineIds.length === 0) {
          throw new Error(formatAgentConfigNotFoundMessage(target.agentConfigId, []));
        }
        for (const mId of candidateMachineIds) {
          await syncScheduleFlockDoc(getMachineFlockDocId(workspaceId, mId), 'machine');
        }
        const allowedMachineIds = new Set<string>(candidateMachineIds);
        const configs = (
          await listMergedAgentConfigs(manager.repo, workspaceId, candidateMachineIds)
        ).filter((config) => allowedMachineIds.has(config.machineId));
        const resolvedConfig = resolveMcpAgentConfigSelection(target.agentConfigId, configs);
        if (!resolvedConfig) {
          throw new Error(formatAgentConfigNotFoundMessage(target.agentConfigId, configs));
        }
        target.agentConfigId = resolvedConfig.id;
      }

      if (target?.project?.kind === 'local') {
        const machineIdForProject = candidateMachineIds[0];
        if (!machineIdForProject) {
          throw new Error(
            formatLocalProjectNotFoundMessage(target.project.localProjectId, [], auth.machineId)
          );
        }
        const machineFlockId = getMachineFlockDocId(workspaceId, machineIdForProject);
        await syncScheduleFlockDoc(machineFlockId, 'machine');
        const flock = await manager.repo.openFlockDoc(machineFlockId);
        const projects = Object.values(
          getMachineFlockLocalProjects(
            readMachineFlockRowsFromFlock(flock.flock, { families: ['localProject'] })
          )
        );
        const resolvedProject = resolveMcpLocalProjectSelection(
          target.project.localProjectId,
          projects
        );
        if (!resolvedProject) {
          throw new Error(
            formatLocalProjectNotFoundMessage(
              target.project.localProjectId,
              projects,
              machineIdForProject
            )
          );
        }
        target.project = { ...target.project, localProjectId: resolvedProject.id };
      }

      return {
        ...draft,
        ...(destination ? { destination } : {}),
        ...(target ? { target } : {}),
      };
    };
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
      channel.actor,
      getServerNow,
      canonicalizeProposalDraft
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
        const document = await repository.owned(id, auth.userId);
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
  const machineId =
    command.action === 'create' || command.action === 'edit'
      ? command.draft.machineId
      : (await repository.read(id))?.definition.machineId;
  if (!machineId) throw new Error('Schedule not found');
  const machineRecord = await manager.repo.getDocMeta(getMachineRoomId(machineId as MachineId));
  const machine = machineRecord?.meta as MachineMeta | undefined;
  const needsTarget = command.action !== 'pause' && command.action !== 'delete';
  if (
    needsTarget &&
    (!machine || isLoroRepoDocDeleted(machineRecord!) || machine.ownerUserId !== auth.userId)
  )
    throw new Error('Schedules can run only on a machine owned by the creator');
  if (needsTarget && !machineSupportsSchedulesProtocol(machine))
    throw new Error('Update the target machine CLI to manage schedules');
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
        userId: auth.userId,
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
        dispatchConfig: { ...resolveTurnDispatchConfig({}), ...draft.agent },
        skipMachineAvailabilityCheck: true,
      });
    }
    await repository.save({
      scheduleId: id,
      draft,
      actorId: auth.userId,
      now,
      activationId: command.requestId,
      activityId: command.requestId,
      create: command.action === 'create',
    });
  } else if (command.action === 'pause' || command.action === 'resume') {
    await repository.setEnabled({
      scheduleId: id,
      enabled: command.action === 'resume',
      actorId: auth.userId,
      now,
      activationId: command.requestId,
      requestId: command.requestId,
      requesterSessionId,
    });
  } else if (command.action === 'run')
    await repository.requestRun({
      scheduleId: id,
      actorId: auth.userId,
      manualRunId: command.requestId,
      now,
    });
  else await repository.delete(id, auth.userId, now);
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
