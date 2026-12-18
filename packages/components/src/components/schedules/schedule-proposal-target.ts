import type { AgentRunRef } from '@/components/shared/agent-run-ref';
import {
  bindAgentRoleTarget,
  getAgentRoleTarget,
  getBuiltinDefaultModeId,
  isMultiTargetAgentRole,
  isSensitiveAcpConfigOptionId,
  snapshotAgentRole,
  type AcpConfigOptionValue,
  type AgentConfigId,
  type AgentConfigMeta,
  type AgentRole,
  type MachineId,
  type ProjectRef,
  type ScheduleDestination,
  type ScheduleProposalMeta,
  type SessionMeta,
} from '@lody/shared';

/** What the conversation the proposal came from was running with. */
export type ProposalConversation = {
  session: SessionMeta;
  /** Effective run config of the conversation's latest user turn. */
  runConfig: {
    modeId?: string;
    modelId?: string;
    configOptionValues?: Record<string, AcpConfigOptionValue>;
  };
};

/**
 * Preserve the conversation/Role ACP value types while excluding credentials.
 */
function scheduleOptionValues(
  values: Record<string, AcpConfigOptionValue> | undefined
): AgentRunRef['configOptionValues'] {
  if (!values) return undefined;
  const entries = Object.entries(values).filter(
    ([id, value]) => value !== undefined && value !== null && !isSensitiveAcpConfigOptionId(id)
  );
  return entries.length ? Object.fromEntries(entries) : undefined;
}

export type ResolvedProposalTarget = {
  agent: AgentRunRef;
  agentConfig: AgentConfigMeta;
  project: ProjectRef | null;
  destination: ScheduleDestination;
  /** Where each value came from, for the card to say so. */
  source: { agent: 'conversation' | 'role' | 'named'; project: 'conversation' | 'named' | 'none' };
  role?: AgentRole;
};

export type ProposalTargetProblem =
  | 'role_not_found'
  | 'role_machine_required'
  | 'agent_not_found'
  | 'machine_mismatch'
  | 'no_agent';

/**
 * Turn a proposal's optional `target` into the concrete configuration a
 * schedule needs.
 *
 * The rule is the one the person agreed to: everything defaults to the
 * conversation the proposal was made in — the Agent, its permission mode, its
 * machine, its project — and a named Role, Agent, machine or project overrides
 * only that part. A Role brings its own pinned run config, so it also replaces
 * the mode. An Agent named without a Role gets the conversation's mode when it
 * is the same Agent, otherwise Lody's builtin default for that Agent; never an
 * elevated mode the person did not choose somewhere.
 */
export function resolveScheduleProposalTarget(args: {
  meta: ScheduleProposalMeta;
  conversation: ProposalConversation | null;
  agents: readonly AgentConfigMeta[];
  roles: readonly AgentRole[];
}): { ok: true; target: ResolvedProposalTarget } | { ok: false; problem: ProposalTargetProblem } {
  const { meta, conversation, agents, roles } = args;
  const named = meta.target ?? {};

  let role: AgentRole | undefined;
  if (named.agentRoleId) {
    const found = roles.find((entry) => entry.id === named.agentRoleId);
    if (!found) return { ok: false, problem: 'role_not_found' };
    // A Role on several machines runs on the named one, else on the
    // conversation's machine when it runs there; it is never guessed.
    const machineId =
      named.machineId ??
      (isMultiTargetAgentRole(found)
        ? conversation?.session.machineId &&
          getAgentRoleTarget(found, conversation.session.machineId)
          ? conversation.session.machineId
          : undefined
        : found.machineId);
    if (!machineId) return { ok: false, problem: 'role_machine_required' };
    role = bindAgentRoleTarget(found, machineId as MachineId);
    if (!role) return { ok: false, problem: 'machine_mismatch' };
  }

  const agentConfigId =
    role?.agentConfigId ?? named.agentConfigId ?? conversation?.session.agentConfigId;
  if (!agentConfigId) return { ok: false, problem: 'no_agent' };
  const agentConfig = agents.find((entry) => entry.id === agentConfigId);
  if (!agentConfig) return { ok: false, problem: 'agent_not_found' };

  // A named machine is a constraint, not a lookup key: the Agent decides the
  // machine, so naming a different one is a contradiction to surface.
  const machineId = named.machineId ?? role?.machineId;
  if (machineId && machineId !== agentConfig.machineId)
    return { ok: false, problem: 'machine_mismatch' };

  const sameAgentAsConversation = conversation?.session.agentConfigId === agentConfig.id;
  const runConfig = role
    ? {
        modeId: role.runConfig.modeId,
        modelId: role.runConfig.modelId,
        configOptionValues: role.runConfig.configOptionValues,
      }
    : sameAgentAsConversation
      ? (conversation?.runConfig ?? {})
      : { modeId: getBuiltinDefaultModeId(agentConfig.cliType, agentConfig.agentType) };

  const configOptionValues = scheduleOptionValues(runConfig.configOptionValues);
  const roleRevision = role ? (typeof role.revision === 'number' ? role.revision : 0) : undefined;
  const agent: AgentRunRef = {
    ...(role?.runConfig.memory ? { memory: role.runConfig.memory } : {}),
    agentConfigId: agentConfig.id as AgentConfigId,
    ...(runConfig.modeId ? { modeId: runConfig.modeId } : {}),
    ...(runConfig.modelId ? { modelId: runConfig.modelId } : {}),
    ...(configOptionValues ? { configOptionValues } : {}),
    ...(role
      ? {
          agentRoleId: role.id,
          agentRoleRevision: roleRevision,
          agentRoleSnapshot: snapshotAgentRole({ ...role, revision: roleRevision! }),
          ...(role.promptPrefix ? { rolePromptPrefix: role.promptPrefix } : {}),
        }
      : {}),
  };

  const destination: ScheduleDestination =
    meta.destination?.kind === 'own_session'
      ? { kind: 'own_session', epoch: 0 }
      : meta.destination?.kind === 'existing_session'
        ? { kind: 'existing_session', sessionId: meta.destination.sessionId }
        : { kind: 'new_session' };

  // A shared chat carries its own workspace; only a fresh chat takes a project.
  const conversationProject =
    conversation?.session.project ??
    (conversation?.session.repoFullName
      ? ({
          kind: 'github',
          repoFullName: conversation.session.repoFullName,
          branch: conversation.session.baseBranch ?? 'main',
        } satisfies ProjectRef)
      : undefined);
  const project =
    destination.kind !== 'new_session' ? null : (named.project ?? conversationProject ?? null);

  return {
    ok: true,
    target: {
      agent,
      agentConfig,
      project,
      destination,
      role,
      source: {
        agent: role ? 'role' : named.agentConfigId ? 'named' : 'conversation',
        project:
          destination.kind !== 'new_session' || !project
            ? 'none'
            : named.project
              ? 'named'
              : 'conversation',
      },
    },
  };
}
