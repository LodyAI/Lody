import {
  ACP_REASONING_EFFORT_CONFIG_ID,
  getAcpCapabilityCacheKey,
  getDeclaredModelControls,
  getReadableAcpCapabilityCacheEntryForRuntimeOverrides,
  isAcpFastModeConfigId,
  isAcpThoughtLevelConfigOption,
  isBuiltinEffortConfigId,
  isSensitiveAcpConfigOptionId,
  isSensitiveAgentRoleConfigOptionKey,
  normalizeLegacyScheduleAgent,
  resolveAcpConfigOptionsForModel,
  resolveDeclaredEffortSupport,
  resolveSessionDefaultConfigOptionValues,
  snapshotAgentRole,
  type AgentConfigId,
  type AgentConfigMeta,
  type AgentRole,
  type BoundAgentRole,
  type MachineViewMeta,
} from '@lody/shared';
import { isComposerAgentRoleApplied } from '@/lib/composer-agent-roles';
import {
  buildAcpSelectorOptions,
  isConfigOptionValueValid,
  isFastModeSelector,
  isSpeedTierSelector,
  isThoughtLevelSelector,
  resolveConfigOptionValue,
} from '@/components/shared/acp-selector-options';
import type { AgentRunRef } from '@/components/shared/agent-run-ref';
import { readAgentStartDefaults } from '@/lib/local-storage-cache';
import { resolvePreferredChatLandingAgentSelection } from '@/lib/chat-landing-defaults';

const isPermissionOrApprovalOption = (configId: string, category: string | undefined): boolean =>
  (category === 'mode' && configId !== 'interaction_mode') ||
  configId === 'mode' ||
  category === '_permission' ||
  /(permission|approval|sandbox)/i.test(configId);

export function reconcileScheduleAgentRunRef(
  agent: AgentRunRef,
  config: AgentConfigMeta | undefined,
  machine: Pick<MachineViewMeta, 'acpCapabilities'> | null | undefined
): AgentRunRef {
  if (!config || !agent.configOptionValues || Object.keys(agent.configOptionValues).length === 0) {
    return agent;
  }
  const capability = getReadableAcpCapabilityCacheEntryForRuntimeOverrides(
    machine?.acpCapabilities?.[getAcpCapabilityCacheKey(config.id)],
    config.runtimeOverrides
  );
  const normalizedValues = normalizeLegacyScheduleAgent(
    agent,
    capability?.configOptions
  ).configOptionValues;
  if (!normalizedValues) return agent;

  const isAcpProbed = config.cliType === 'registry' || config.cliType === 'custom';
  const modelOption = capability?.configOptions?.find(
    (option) => option.category === 'model' && option.type === 'select'
  );
  const rawModelOptionValue = modelOption ? normalizedValues[modelOption.id] : undefined;
  const explicitModelId = isAcpProbed
    ? typeof rawModelOptionValue === 'string'
      ? rawModelOptionValue
      : undefined
    : (agent.modelId ??
      (typeof rawModelOptionValue === 'string' ? rawModelOptionValue : undefined));
  const selectedModelId =
    explicitModelId ??
    (typeof modelOption?.currentValue === 'string' ? modelOption.currentValue : undefined);

  const options = buildAcpSelectorOptions({
    configId: config.id,
    cliType: config.cliType,
    agentType: config.agentType,
    selectedModeId: agent.modeId,
    selectedModelId: explicitModelId,
    configOptionValues: normalizedValues,
    runtimeOverrides: config.runtimeOverrides,
    machine: machine ?? null,
  });
  if (options.capabilityAuthority !== 'authoritative' || !capability) {
    return agent;
  }

  const forModel = resolveAcpConfigOptionsForModel(
    capability.configOptions,
    capability.observedModelConfigOptions,
    selectedModelId
  );
  const hasModelOptionList =
    forModel.source === 'observed' ||
    (forModel.source === 'snapshot' && Boolean(capability.configOptions?.length));
  const declaredControls = getDeclaredModelControls(capability, selectedModelId);
  const effortKnown =
    hasModelOptionList ||
    resolveDeclaredEffortSupport(capability, selectedModelId).state !== 'unknown' ||
    Boolean(
      selectedModelId &&
      capability.modelReasoningEfforts &&
      Object.hasOwn(capability.modelReasoningEfforts, selectedModelId)
    );
  const fastKnown =
    hasModelOptionList ||
    declaredControls?.fastMode !== undefined ||
    declaredControls?.speedTiers !== undefined;
  const snapshotEffortIds = new Set(
    (capability.configOptions ?? [])
      .filter(isAcpThoughtLevelConfigOption)
      .map((option) => option.id)
  );
  const capabilityOptionsById = new Map(
    [...(capability.configOptions ?? []), ...(forModel.configOptions ?? [])].map((option) => [
      option.id,
      option,
    ])
  );
  const selectorsById = new Map(
    options.configOptionSelectors.map((selector) => [selector.configId, selector])
  );

  const nextValues: NonNullable<AgentRunRef['configOptionValues']> = {};
  let changed = false;

  for (const [configId, rawValue] of Object.entries(agent.configOptionValues)) {
    const normalizedValue = normalizedValues[configId] ?? rawValue;
    const selector = selectorsById.get(configId);
    const category = selector?.category ?? capabilityOptionsById.get(configId)?.category;

    if (
      category === 'model' ||
      configId === 'model' ||
      isPermissionOrApprovalOption(configId, category)
    ) {
      nextValues[configId] = rawValue;
      continue;
    }

    const isEffort =
      (selector !== undefined && isThoughtLevelSelector(selector)) ||
      snapshotEffortIds.has(configId) ||
      configId === ACP_REASONING_EFFORT_CONFIG_ID ||
      isBuiltinEffortConfigId(configId);
    const isFast =
      (selector !== undefined && (isFastModeSelector(selector) || isSpeedTierSelector(selector))) ||
      isAcpFastModeConfigId(configId);

    if (isEffort && !effortKnown) {
      nextValues[configId] = rawValue;
      continue;
    }
    if (isFast && !fastKnown) {
      nextValues[configId] = rawValue;
      continue;
    }
    if (!isEffort && !isFast && !hasModelOptionList) {
      nextValues[configId] = rawValue;
      continue;
    }

    if (!selector) {
      changed = true;
      continue;
    }

    const resolvedValue = resolveConfigOptionValue(selector, normalizedValue);
    if (!isConfigOptionValueValid(selector, resolvedValue)) {
      changed = true;
      continue;
    }
    nextValues[configId] = resolvedValue;
    if (resolvedValue !== rawValue) changed = true;
  }

  if (!changed) return agent;
  const { configOptionValues: _, ...rest } = agent;
  return Object.keys(nextValues).length > 0 ? { ...rest, configOptionValues: nextValues } : rest;
}

/**
 * Seed the permission control shown by the composer when unset:
 * an advertised `_permission` option wins; otherwise the mode list; otherwise
 * a `mode`-category option (how probed custom/registry agents publish it).
 */
function seedSchedulePermissionDefaults(
  options: ReturnType<typeof buildAcpSelectorOptions>,
  values: NonNullable<AgentRunRef['configOptionValues']>,
  explicitModeId: string | undefined
): string | undefined {
  const fillFrom = (category: string) => {
    for (const selector of options.configOptionSelectors) {
      if (
        selector.category === category &&
        selector.configId !== 'interaction_mode' &&
        values[selector.configId] === undefined
      ) {
        values[selector.configId] = selector.currentValue;
      }
    }
  };
  const hasPermissionOptions = options.configOptionSelectors.some(
    (selector) => selector.category === '_permission'
  );
  if (hasPermissionOptions) fillFrom('_permission');
  else if (options.modeOptions.length === 0 && !explicitModeId) fillFrom('mode');
  // Credentials never belong in a schedule definition (its schema rejects them).
  for (const id of Object.keys(values)) if (isSensitiveAcpConfigOptionId(id)) delete values[id];

  if (explicitModeId) return explicitModeId;
  return options.modeOptions.length > 0 ? (options.defaultModeId ?? undefined) : undefined;
}

/**
 * Freeze a machine-bound Agent Role into a Schedule `AgentRunRef`.
 * Single constructor shared by the schedule editor and proposal acceptance so
 * Role provenance (`agentRole`), memory, and credential filtering never drift.
 */
export function freezeAgentRoleIntoRunRef(
  role: BoundAgentRole,
  overrides?: {
    modeId?: string;
    configOptionValues?: AgentRunRef['configOptionValues'];
  }
): AgentRunRef {
  const rawValues = overrides?.configOptionValues ?? role.runConfig.configOptionValues;
  const filteredEntries = Object.entries(rawValues ?? {}).filter(
    ([id, value]) =>
      value !== undefined && value !== null && !isSensitiveAgentRoleConfigOptionKey(id)
  );
  const configOptionValues = filteredEntries.length
    ? Object.fromEntries(filteredEntries)
    : undefined;
  const modeId = overrides?.modeId ?? role.runConfig.modeId;
  const revision = typeof role.revision === 'number' ? role.revision : 0;

  return {
    ...(role.runConfig.memory ? { memory: role.runConfig.memory } : {}),
    agentConfigId: role.agentConfigId as AgentConfigId,
    ...(modeId ? { modeId } : {}),
    ...(role.runConfig.modelId ? { modelId: role.runConfig.modelId } : {}),
    ...(configOptionValues ? { configOptionValues } : {}),
    agentRole: {
      id: role.id,
      revision,
      snapshot: snapshotAgentRole({ ...role, revision }),
      ...(role.promptPrefix ? { promptPrefix: role.promptPrefix } : {}),
    },
  };
}

/**
 * The run configuration the chat landing would show for this Agent: its
 * remembered model, options and permission under the Provider's session
 * defaults (`readAgentStartDefaults`), falling back to the Agent's own defaults. A schedule starts from what the person already
 * uses to chat instead of an empty menu.
 *
 * When advertised, permission is filled — the mode the landing would display, or the
 * current value of an advertised `_permission` option — so the editor opens
 * showing a choice the person can see and change, not an unset control.
 */
export function seedScheduleAgentRunRef(
  config: AgentConfigMeta,
  machine: Pick<MachineViewMeta, 'acpCapabilities'> | null | undefined
): AgentRunRef {
  const cached = readAgentStartDefaults(config);
  const effectiveModelId =
    cached?.modelId ??
    (typeof cached?.configOptionValues?.model === 'string'
      ? cached.configOptionValues.model
      : undefined);
  const cachedConfigOptionValues = cached
    ? resolveSessionDefaultConfigOptionValues(
        {
          ...(cached.modelId ? { modelId: cached.modelId } : {}),
          configOptionValues: cached.configOptionValues ?? {},
          ...(cached.modelConfigOptionValues
            ? { modelConfigOptionValues: cached.modelConfigOptionValues }
            : {}),
        },
        effectiveModelId
      )
    : undefined;
  const options = buildAcpSelectorOptions({
    configId: config.id,
    cliType: config.cliType,
    agentType: config.agentType,
    selectedModeId: cached?.modeId,
    selectedModelId: cached?.modelId,
    configOptionValues: cachedConfigOptionValues,
    runtimeOverrides: config.runtimeOverrides,
    machine: machine ?? null,
  });
  const values: NonNullable<AgentRunRef['configOptionValues']> = {};
  for (const [id, value] of Object.entries(cachedConfigOptionValues ?? {})) values[id] = value;

  const validCachedModeId =
    cached?.modeId && options.modeOptions.some((mode) => mode.value === cached.modeId)
      ? cached.modeId
      : undefined;
  const modeId = seedSchedulePermissionDefaults(options, values, validCachedModeId);
  const modelId = cached?.modelId ?? undefined;
  return reconcileScheduleAgentRunRef(
    {
      agentConfigId: config.id as AgentConfigId,
      ...(modeId ? { modeId } : {}),
      ...(modelId ? { modelId } : {}),
      ...(Object.keys(values).length ? { configOptionValues: values } : {}),
    },
    config,
    machine
  );
}

/** Drop Role provenance while preserving the Agent and every configured option. */
export function stripScheduleAgentRole(agent: AgentRunRef): AgentRunRef {
  if (!agent.agentRole) return agent;
  const { agentRole: _, ...rest } = agent;
  return rest;
}

/**
 * Freeze a bound Agent Role target into a Schedule `AgentRunRef`.
 *
 * Pinned Role settings are preserved verbatim (minus credentials). Any
 * unpinned permission control is seeded with the Agent's advertised default
 * so the permission button shows a concrete choice when the Role leaves it open.
 */
export function buildScheduleAgentRunRefFromRole(
  role: BoundAgentRole,
  config: Pick<AgentConfigMeta, 'cliType' | 'agentType' | 'runtimeOverrides'>,
  machine: Pick<MachineViewMeta, 'acpCapabilities'> | null | undefined
): AgentRunRef {
  const values: NonNullable<AgentRunRef['configOptionValues']> = {};
  for (const [id, value] of Object.entries(role.runConfig.configOptionValues ?? {})) {
    if (value !== undefined && value !== null && !isSensitiveAgentRoleConfigOptionKey(id)) {
      values[id] = value;
    }
  }
  const options = buildAcpSelectorOptions({
    configId: role.agentConfigId,
    cliType: config.cliType,
    agentType: config.agentType,
    selectedModeId: role.runConfig.modeId,
    selectedModelId: role.runConfig.modelId,
    configOptionValues: values,
    runtimeOverrides: config.runtimeOverrides,
    machine: machine ?? null,
  });
  const modeId = seedSchedulePermissionDefaults(options, values, role.runConfig.modeId);
  return freezeAgentRoleIntoRunRef(role, {
    modeId,
    configOptionValues: values,
  });
}

/**
 * Keep Role identity only while an edit still satisfies every setting that
 * Role pinned (e.g. toggling Plan mode or editing an unpinned permission);
 * changing the Agent or any pinned knob detaches the Role while keeping the edit.
 */
export function applyScheduleAgentEdit(
  next: AgentRunRef,
  activeRole: AgentRole | null,
  machineId: AgentRole['machineId'] | null | undefined,
  normalizedOptionValues?: Record<
    string,
    AgentRunRef['configOptionValues'] extends Record<string, infer V> | undefined ? V : never
  >
): AgentRunRef {
  if (!next.agentRole) return next;
  if (!activeRole || !machineId) return stripScheduleAgentRole(next);
  const stillMatches = isComposerAgentRoleApplied(activeRole, {
    agentSelection: { agentId: next.agentConfigId, machineId },
    modeId: next.modeId ?? null,
    modelId: next.modelId ?? null,
    configOptionValues: normalizedOptionValues ?? next.configOptionValues ?? {},
  });
  return stillMatches ? next : stripScheduleAgentRole(next);
}

/**
 * The Agent a new schedule starts with: the chat landing's last choice when it
 * runs on one of `machines`, else the landing's own fallback for them (same
 * agent type on the preferred machine, then any agent).
 */
export function pickScheduleAgent({
  landing,
  agents,
  machines,
}: {
  landing: {
    agentId?: string | null;
    machineId?: string | null;
    ordinaryAgentId?: string | null;
    ordinaryMachineId?: string | null;
  } | null;
  agents: AgentConfigMeta[];
  /** Machines the schedule may run on (the person's own). */
  machines: Map<string, MachineViewMeta>;
}): AgentConfigMeta | undefined {
  const selection = resolvePreferredChatLandingAgentSelection({
    preferredAgentId: landing?.ordinaryAgentId ?? landing?.agentId,
    preferredMachineId: landing?.ordinaryMachineId ?? landing?.machineId,
    executorConfigs: agents.filter((config) => machines.has(config.machineId)),
    machines,
  });
  return selection ? agents.find((config) => config.id === selection.agentId) : undefined;
}
