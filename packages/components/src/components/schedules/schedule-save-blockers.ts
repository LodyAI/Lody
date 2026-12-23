import type { AgentRunRef } from '@/components/shared/agent-run-ref';
import { machineSupportsManagedCloudSchedules } from '@/lib/cloud-machines';
import type { TFunction } from 'i18next';
import {
  getAcpCapabilityCacheEntryAuthority,
  getAcpCapabilityCacheKey,
  getReadableAcpCapabilityCacheEntryForRuntimeOverrides,
  isAcpPermissionConfigOption,
  machineSupportsScheduleAgentRoleProtocol,
  machineSupportsScheduleMcpProtocol,
  machineSupportsSchedulesProtocol,
  normalizeLegacyScheduleAgent,
  withAcpConfigOptionsForModel,
  type AgentConfigMeta,
  type MachineLegacyMetaFields,
  type MachineMeta,
  type McpServerId,
  type ProjectRef,
  type ScheduleDestination,
} from '@lody/shared';

export type ScheduleSaveContext = {
  /** Read-only reason from the container (not owner / machine too old). */
  disabledReason?: string;
  workspaceReady: boolean;
  userId?: string;
  agent: AgentRunRef | null;
  agentConfig: AgentConfigMeta | null | undefined;
  machine: (MachineMeta & MachineLegacyMetaFields) | undefined;
  machineIsReadyCloudMachine?: boolean;
  machineIsCloudMachine?: boolean;
  /** `null` is a deliberate chat-only schedule, not an unfinished form. */
  project: ProjectRef | null;
  /** Local projects available on the agent's machine. */
  machineLocalProjectIds: ReadonlySet<string>;
  destination: ScheduleDestination;
  /** Explicit per-schedule MCP selection (`undefined` inherits defaults). */
  mcpServerIds?: readonly McpServerId[];
  /**
   * The chat runs will be appended to, once it exists: a picked chat, or an
   * owned chat after its first run. Its Agent and machine are then fixed.
   */
  destinationSession?: { agentConfigId: string; machineId: string } | null;
};

/**
 * Where a save blocker is marked. There is deliberately no `project` mark: a
 * mark beside the project chip reads as "a project is required", and none is.
 * The one project problem (a local project not on the chosen machine) is a
 * `form` reason beside Save.
 */
export type ScheduleIssueField = 'form' | 'machine' | 'agent' | 'destination' | 'mcp';

export type ScheduleSaveIssue = {
  field: ScheduleIssueField;
  /**
   * `missing` is an unfinished form (nothing chosen yet) and is only marked
   * once the person tries to save; `invalid` is a real conflict and is marked
   * at once.
   */
  kind: 'missing' | 'invalid';
  message: string;
};

/**
 * Every reason this schedule cannot be saved, in the order a person would fix
 * them, each tagged with the control that fixes it. One list drives the field
 * markers, the Save guard and the proposal card, so they can never disagree.
 *
 * Project is deliberately absent: a schedule with no project runs as a plain
 * chat. Only a project that IS chosen has to exist on the target machine.
 */
export function collectScheduleSaveIssues(
  context: ScheduleSaveContext,
  t: TFunction
): ScheduleSaveIssue[] {
  const issues: ScheduleSaveIssue[] = [];
  const push = (field: ScheduleIssueField, kind: ScheduleSaveIssue['kind'], message: string) =>
    issues.push({ field, kind, message });
  if (context.disabledReason) push('form', 'invalid', context.disabledReason);
  if (!context.workspaceReady || !context.userId)
    push(
      'form',
      'invalid',
      t('schedules.workspaceNotReady', 'Wait for your workspace and account to finish loading.')
    );
  const { agent, agentConfig, machine } = context;
  if (!agentConfig || !agent) {
    push('agent', 'missing', t('schedules.requireAgent', 'Choose an available Agent.'));
  } else {
    if (!context.disabledReason) {
      if (!machine)
        push(
          'machine',
          'invalid',
          t(
            'schedules.machineMissing',
            'The selected machine is unavailable. Start Lody on it and wait for it to sync, or choose another Agent.'
          )
        );
      else if (
        context.userId &&
        machine.ownerUserId !== context.userId &&
        !context.machineIsReadyCloudMachine
      )
        push(
          'machine',
          'invalid',
          t('schedules.requireOwnedMachine', 'Choose an Agent on a machine you own.')
        );
      else if (!machineSupportsSchedulesProtocol(machine))
        push(
          'machine',
          'invalid',
          t('schedules.upgrade', 'Update the target machine’s CLI to edit schedules.')
        );
      else if (
        (context.machineIsReadyCloudMachine || context.machineIsCloudMachine) &&
        !machineSupportsManagedCloudSchedules(machine)
      )
        push(
          'machine',
          'invalid',
          t('cloudMachines.schedules.upgrade', 'Update this Cloud Machine to use schedules.')
        );
    }
  }
  if (
    context.project?.kind === 'local' &&
    agentConfig &&
    !context.machineLocalProjectIds.has(context.project.localProjectId)
  )
    push(
      'form',
      'invalid',
      t('schedules.projectMachine', 'Choose a Project on the selected machine.')
    );
  if (context.destination.kind === 'existing_session' && !context.destination.sessionId)
    push(
      'destination',
      'missing',
      t('schedules.destination.requireChat', 'Choose a chat to send runs into.')
    );
  // A shared chat already has an Agent on a machine; the CLI refuses to append
  // a turn driven by any other. Say so here rather than at dispatch time.
  const session = context.destinationSession;
  if (session && agentConfig && agentConfig.id !== session.agentConfigId)
    push(
      'agent',
      'invalid',
      t('schedules.destination.agentMismatch', 'Use the Agent this chat already runs with.')
    );
  if (session && agentConfig && agentConfig.machineId !== session.machineId)
    push(
      'destination',
      'invalid',
      t('schedules.destination.machineMismatch', 'The chat lives on a different machine.')
    );
  if (
    !context.disabledReason &&
    agent &&
    agentConfig &&
    machine
  ) {
    const capability = getReadableAcpCapabilityCacheEntryForRuntimeOverrides(
      machine.acpCapabilities?.[getAcpCapabilityCacheKey(agentConfig.id)],
      agentConfig.runtimeOverrides
    );
    const authority = capability
      ? getAcpCapabilityCacheEntryAuthority(capability, agentConfig.runtimeOverrides)
      : 'unavailable';
    if (capability && authority === 'authoritative') {
      const modelOption = capability.configOptions?.find(
        (option) => option.category === 'model' && option.type === 'select'
      );
      const rawModelOption = modelOption ? agent.configOptionValues?.[modelOption.id] : undefined;
      const targetModelId =
        agent.modelId ?? (typeof rawModelOption === 'string' ? rawModelOption : undefined);
      const effectiveCapability = withAcpConfigOptionsForModel(capability, targetModelId);
      const effectiveOptions = effectiveCapability.configOptions ?? [];
      const normalized = normalizeLegacyScheduleAgent(agent, effectiveOptions);
      let permissionInvalid = false;

      if (normalized.modeId) {
        const supportedModes = new Set<string>(
          (effectiveCapability.modes ?? []).map((mode) => mode.id)
        );
        for (const option of effectiveOptions) {
          if (option.category === 'mode' && option.type === 'select') {
            for (const choice of option.options) supportedModes.add(choice.value);
          }
        }
        if (!supportedModes.has(normalized.modeId)) {
          permissionInvalid = true;
        }
      }

      if (!permissionInvalid && normalized.configOptionValues) {
        const optionsById = new Map(effectiveOptions.map((option) => [option.id, option]));
        for (const [id, value] of Object.entries(normalized.configOptionValues)) {
          const option = optionsById.get(id);
          const isPermissionEntry = option
            ? isAcpPermissionConfigOption(option) || option.category === 'mode'
            : isAcpPermissionConfigOption({ id }) || id === 'mode';
          if (!isPermissionEntry) continue;
          if (!option) {
            permissionInvalid = true;
            break;
          }
          if (
            option.type === 'select' &&
            (typeof value !== 'string' || !option.options.some((choice) => choice.value === value))
          ) {
            permissionInvalid = true;
            break;
          }
        }
      }

      if (permissionInvalid) {
        push(
          'agent',
          'invalid',
          t(
            'schedules.errors.PERMISSION_UNAVAILABLE',
            'Choose a permission mode supported by the Agent, then save again.'
          )
        );
      }
    }
  }
  if (
    !context.disabledReason &&
    agent?.agentRole &&
    machine &&
    machineSupportsSchedulesProtocol(machine) &&
    !machineSupportsScheduleAgentRoleProtocol(machine)
  )
    push(
      'agent',
      'invalid',
      t(
        'schedules.agentRole.upgrade',
        'Update the target machine’s CLI to use Agent Roles in schedules.'
      )
    );
  if (
    !context.disabledReason &&
    context.mcpServerIds !== undefined &&
    machine &&
    machineSupportsSchedulesProtocol(machine) &&
    !machineSupportsScheduleMcpProtocol(machine)
  )
    push(
      'mcp',
      'invalid',
      // `[]` ("none") is as explicit as a list of servers; only "follow default"
      // (undefined) saves on a machine below schedules v4.
      t(
        'schedules.mcp.upgrade',
        'This machine cannot set MCP servers for a single schedule. Choosing servers or “{{disableAll}}” both count as a per-schedule choice. To save, pick “{{followDefault}}” in the MCP menu, or run the schedule on a machine that supports per-schedule MCP selection.',
        {
          followDefault: t('schedules.mcp.followDefault', 'Follow default'),
          disableAll: t('schedules.mcp.disableAll', 'None (disable external MCP)'),
        }
      )
    );
  return issues;
}

/** The same rule as plain messages, for surfaces with one list of reasons. */
export function collectScheduleSaveBlockers(context: ScheduleSaveContext, t: TFunction): string[] {
  return collectScheduleSaveIssues(context, t).map((issue) => issue.message);
}
