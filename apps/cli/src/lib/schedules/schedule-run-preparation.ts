import { readSessionHistoryMetadata } from '@lody/shared/session-data';
import { SessionRunConfigValidationError } from '@/commands/session-catalog-read';
import {
  getSessionRoomId,
  inputBlocksToHistoryItems,
  isLoroRepoDocDeleted,
  normalizeLegacyScheduleAgent,
  resolveSessionMcpSelection,
  scheduleOwnSessionId,
  type AgentConfigMeta,
  type LocalProjectId,
  type MachineMeta,
  type McpServerId,
  type ProjectRef,
  type ScheduleAgentRole,
  type ScheduleDefinition,
  type ScheduleDestination,
  type ScheduledMessage,
  type SessionId,
  type SessionMeta,
  type WorkspaceId,
} from '@lody/shared';
import type { PreparedSessionInput } from '../prepared-session-input';
import { WorkspaceSyncUnavailableError } from '../command-runtime';
import {
  readProjectDefaultMcpIds,
  syncMcpCatalog,
  waitForMcpDefaultCatalog,
} from '../workspace-mcp-store';
import { createSessionBackend } from '@/session/session-backend';
import { ScheduleConfigurationError } from './schedule-engine';

import { buildProjectOptions } from './schedule-project-options';

/**
 * The two decisions that turn a Schedule definition into one Session's inputs:
 * which selectors describe its workspace, and which target owns it.
 *
 * They are pure and separate from `schedule-workspace.ts` because this is where
 * "no project" has to hold: a chat-only schedule must reach `prepareSessionInput`
 * with no repository, local project, branch or worktree selector at all, and
 * with no `project` on the target — not with a default filled in behind it.
 */
export type ScheduleRunIdentity = {
  sessionId: SessionId;
  userTurnId: string;
  agentConfigId: string;
  title: string;
  project?: ProjectRef;
  role?: ScheduleAgentRole;
};

export function buildScheduleSessionCreateOptions(
  run: ScheduleRunIdentity
): Record<string, unknown> {
  return {
    agentConfig: run.agentConfigId,
    sessionId: run.sessionId,
    userTurnId: run.userTurnId,
    title: run.title,
    // The Schedule engine has already refreshed workspace meta for this run.
    workspaceMetaPrewriteSatisfied: true,
    ...buildProjectOptions(run.project),
    ...(run.role
      ? {
          agentRoleId: run.role.id,
          ...(run.role.revision !== undefined ? { agentRoleRevision: run.role.revision } : {}),
          ...(run.role.snapshot ? { agentRoleSnapshot: run.role.snapshot } : {}),
          ...(run.role.promptPrefix !== undefined
            ? { agentRolePromptPrefix: run.role.promptPrefix }
            : {}),
        }
      : {}),
  };
}

export function buildScheduleRunTarget(target: {
  targetMachine: MachineMeta;
  agentConfig: AgentConfigMeta;
  project?: ProjectRef;
}): { targetMachine: MachineMeta; agentConfig: AgentConfigMeta; project?: ProjectRef } {
  return {
    targetMachine: target.targetMachine,
    agentConfig: target.agentConfig,
    ...(target.project ? { project: target.project } : {}),
  };
}

/**
 * The local project id a run requires on its owning machine before handoff, or
 * `undefined` when there is nothing to look up.
 */
export function scheduleRequiredLocalProjectId(
  project: ProjectRef | undefined
): LocalProjectId | undefined {
  return project?.kind === 'local' ? project.localProjectId : undefined;
}

/** The chat a destination sends into, or `undefined` for a fresh chat per run. */
export function scheduleDestinationSessionId(
  scheduleId: string,
  destination: ScheduleDestination
): SessionId | undefined {
  if (destination.kind === 'own_session')
    return scheduleOwnSessionId(scheduleId, destination.epoch);
  if (destination.kind === 'existing_session') return destination.sessionId as SessionId;
  return undefined;
}

export type DestinationSessionState =
  | { kind: 'absent' }
  | { kind: 'deleted' }
  | { kind: 'present'; meta: SessionMeta };

/**
 * Why a shared chat cannot take this schedule's runs, or `null` when it can.
 *
 * A chat the person picked must exist; a chat the schedule owns may not exist
 * yet (it is created by the first run). Either way, once it exists it must be
 * this owner's, on this machine, driven by this schedule's Agent — those are
 * exactly the fields `materializePreparedSessionInput` refuses to change, so
 * checking them here turns a late identity conflict into a named, recoverable
 * configuration problem.
 */
export function destinationSessionProblem(args: {
  destination: ScheduleDestination;
  session: DestinationSessionState;
  userId: string;
  machineId: string;
  agentConfigId: string;
}): 'SESSION_UNAVAILABLE' | null {
  const { destination, session } = args;
  if (destination.kind === 'new_session') return null;
  if (session.kind === 'deleted') return 'SESSION_UNAVAILABLE';
  if (session.kind === 'absent')
    return destination.kind === 'existing_session' ? 'SESSION_UNAVAILABLE' : null;
  const meta = session.meta;
  return meta.userId === args.userId &&
    meta.machineId === args.machineId &&
    meta.agentConfigId === args.agentConfigId
    ? null
    : 'SESSION_UNAVAILABLE';
}

/**
 * Map deterministic Session run-config rejections to recoverable Schedule
 * configuration codes, leaving transient/infrastructure errors retryable.
 */
export function mapSchedulePrepareError(error: unknown): unknown {
  if (error instanceof SessionRunConfigValidationError) {
    return new ScheduleConfigurationError(
      error.category === 'permission' ? 'PERMISSION_UNAVAILABLE' : 'OWNER_OR_AGENT_UNAVAILABLE'
    );
  }
  return error;
}

/** Adapt legacy persisted values only at the Schedule-to-Session boundary. */
export async function resolveScheduleAgentRunConfig(
  manager: import('../loro/doc').LoroDocumentManager,
  workspaceId: WorkspaceId,
  machineId: MachineMeta['id'],
  agent: ScheduleDefinition['agent']
): Promise<ScheduleDefinition['agent']> {
  if (!agent.configOptionValues) return agent;
  const { readAgentAcpCapability } = await import('@/commands/session');
  const capability = await readAgentAcpCapability({
    manager,
    workspaceId,
    machineId,
    agentConfigId: agent.agentConfigId as AgentConfigMeta['id'],
    localOnly: true,
  });
  return normalizeLegacyScheduleAgent(agent, capability?.configOptions);
}

/**
 * Resolve the concrete MCP server selection frozen into one scheduled run.
 *
 * Precedence:
 * 1. Complete scheduled-message payload (`message.mcpServerIds`, including `[]`).
 * 2. Explicit schedule selection (`definition.mcpServerIds`, including `[]`).
 * 3. Inherited default (`definition.mcpServerIds === undefined`):
 *    - Existing destination chat (`existing_session`, or `own_session` after its
 *      first run) inherits that chat's recorded selection.
 *    - New chat (`new_session`, or `own_session` before its first run) resolves
 *      the project/workspace default after confirming the catalog baseline.
 */
export async function resolveScheduleRunMcpServerIds(args: {
  manager: import('../loro/doc').LoroDocumentManager;
  workspaceId: WorkspaceId;
  machineId: MachineMeta['id'];
  definition: Pick<ScheduleDefinition, 'scheduleId' | 'destination' | 'project' | 'mcpServerIds'>;
  message?: ScheduledMessage;
  localOnly: boolean;
}): Promise<McpServerId[]> {
  if (args.message?.mcpServerIds !== undefined) {
    return [...args.message.mcpServerIds] as McpServerId[];
  }
  if (args.definition.mcpServerIds !== undefined) {
    return [...args.definition.mcpServerIds];
  }
  const destinationSessionId = scheduleDestinationSessionId(
    args.definition.scheduleId,
    args.definition.destination
  );
  if (destinationSessionId) {
    const sessionRecord = await args.manager.repo.getDocMeta(
      getSessionRoomId(destinationSessionId)
    );
    if (sessionRecord?.meta && !isLoroRepoDocDeleted(sessionRecord)) {
      const session = await args.manager.getOrCreateSessionDoc(destinationSessionId);
      const backend = await createSessionBackend(session, sessionRecord.meta as SessionMeta);
      const [history, queue] = await Promise.all([
        readSessionHistoryMetadata(backend.history),
        backend.getMessageQueue(),
      ]);
      return resolveSessionMcpSelection(history, queue);
    }
  }
  if (!args.localOnly) {
    try {
      if (args.manager.hasWorkspaceCatalogReader?.()) {
        await waitForMcpDefaultCatalog(args.manager, args.workspaceId);
      } else {
        await syncMcpCatalog(args.manager, args.workspaceId);
      }
    } catch (error) {
      if (error instanceof WorkspaceSyncUnavailableError) {
        throw new ScheduleConfigurationError('MCP_CATALOG_UNAVAILABLE');
      }
      throw error;
    }
  }
  return readProjectDefaultMcpIds(
    args.manager.repo,
    args.workspaceId,
    args.definition.project,
    args.machineId
  );
}

/** Keep display content and frozen execution input identical before the ledger takes custody. */
export function withScheduledMessageInput(
  prepared: PreparedSessionInput,
  message: ScheduledMessage
): PreparedSessionInput {
  if (!prepared.userTurn.inputConfig)
    throw new Error('Scheduled message has no execution configuration');
  return {
    ...prepared,
    userTurn: {
      ...prepared.userTurn,
      items: inputBlocksToHistoryItems(message.inputBlocks),
      inputConfig: { ...prepared.userTurn.inputConfig, inputBlocks: message.inputBlocks },
    },
  };
}
