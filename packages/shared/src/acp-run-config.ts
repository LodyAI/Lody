import {
  getBuiltinModelControlBinding,
  getDeclaredModelControls,
  getModelEffortChoices,
  isBuiltinEffortConfigId,
} from './acp-model-capabilities';
import { resolveAcpConfigOptionsForModel } from './acp-model-config-options';
/**
 * Semantic run-config selection (model / reasoning effort / fast mode / plan mode)
 * resolved against an agent's ACP capabilities.
 *
 * ACP agents express these as arbitrary `configOptions` whose ids differ per
 * agent (Codex uses `reasoning_effort` + `fast-mode` + Core's `plan_mode`, Claude Code
 * uses `effort` + `fast` and expresses planning as a permission mode). Callers
 * that only know the semantics — the MCP session tools — describe what they want
 * here and let this module map it onto the concrete option ids the target agent
 * actually advertises.
 */

import type { AcpCapabilityCacheEntry, AcpConfigOptionSummary, AcpConfigOptionValue } from './ai';
import { LODY_PLAN_MODE_CONFIG_ID } from 'acp-extension-core';
export { LODY_PLAN_MODE_CONFIG_ID } from 'acp-extension-core';

/**
 * Config option ids that carry the agent's "fast mode" toggle: Codex publishes
 * `fast-mode`, Claude Code publishes `fast`.
 */
export const ACP_FAST_MODE_CONFIG_IDS = ['fast-mode', 'fast'] as const;

/** Legacy Codex config option, retained for older agents and capability caches. */
export const ACP_COLLABORATION_MODE_CONFIG_ID = 'collaboration_mode';
export const ACP_COLLABORATION_MODE_DEFAULT_VALUE = 'default';
export const ACP_COLLABORATION_MODE_PLAN_VALUE = 'plan';

/** Sorbet behavior-backed Plan toggle (`on` / `off`) when boolean options are not advertised. */
export const ACP_BEHAVIOR_PLAN_CONFIG_ID = 'behavior:plan';

/** Legacy config option id that carries reasoning effort without a category. */
export const ACP_REASONING_EFFORT_CONFIG_ID = 'reasoning_effort';

/** Category agents use for the reasoning-effort/thinking-level option. */
export const ACP_THOUGHT_LEVEL_CATEGORY = 'thought_level';

export const ACP_CONFIG_OPTION_ON_VALUE = 'on';
export const ACP_CONFIG_OPTION_OFF_VALUE = 'off';
export const ACP_FAST_MODE_VALUE_FAST = 'fast';
export const ACP_FAST_MODE_VALUE_ULTRAFAST = 'ultrafast';
export const ACP_FAST_MODE_NORMAL_ALIASES = ['off', 'normal', 'standard', 'default'] as const;

export type NormalizedAcpSpeedTier =
  | typeof ACP_CONFIG_OPTION_OFF_VALUE
  | typeof ACP_FAST_MODE_VALUE_FAST
  | typeof ACP_FAST_MODE_VALUE_ULTRAFAST;

export const isAcpNormalSpeedAlias = (value: unknown): boolean =>
  typeof value === 'string' &&
  (ACP_FAST_MODE_NORMAL_ALIASES as readonly string[]).includes(value.trim().toLowerCase());

/**
 * Normalizes caller-facing speed tier inputs (`false`/`'normal'`/`'standard'`/`'off'`,
 * `true`/`'fast'`/`'on'`, `'ultrafast'`) into the canonical ACP speed tier token.
 */
export const normalizeAcpSpeedTierValue = (
  value: string | boolean
): NormalizedAcpSpeedTier | undefined => {
  if (typeof value === 'boolean') {
    return value ? ACP_FAST_MODE_VALUE_FAST : ACP_CONFIG_OPTION_OFF_VALUE;
  }
  const normalized = value.trim().toLowerCase();
  if ((ACP_FAST_MODE_NORMAL_ALIASES as readonly string[]).includes(normalized)) {
    return ACP_CONFIG_OPTION_OFF_VALUE;
  }
  if (
    normalized === ACP_FAST_MODE_VALUE_FAST ||
    normalized === ACP_CONFIG_OPTION_ON_VALUE ||
    normalized === 'priority'
  ) {
    return ACP_FAST_MODE_VALUE_FAST;
  }
  if (normalized === ACP_FAST_MODE_VALUE_ULTRAFAST) {
    return ACP_FAST_MODE_VALUE_ULTRAFAST;
  }
  return undefined;
};

/** Permission mode id that means "plan without editing" across builtin agents. */
export const ACP_PLAN_PERMISSION_MODE_ID = 'plan';

export const isAcpFastModeConfigId = (configId: string): boolean =>
  (ACP_FAST_MODE_CONFIG_IDS as readonly string[]).includes(configId);

/**
 * Whether an option id carries a per-model control (effort or Fast), judged by
 * id alone for values whose option the current model may not even have.
 */
export const isPerModelControlConfigId = (configId: string): boolean =>
  isAcpFastModeConfigId(configId) ||
  configId === ACP_REASONING_EFFORT_CONFIG_ID ||
  isBuiltinEffortConfigId(configId);

type ConfigOptionIdentity = Pick<AcpConfigOptionSummary, 'id' | 'category'>;

export const isAcpThoughtLevelConfigOption = (option: ConfigOptionIdentity): boolean =>
  option.id === ACP_REASONING_EFFORT_CONFIG_ID || option.category === ACP_THOUGHT_LEVEL_CATEGORY;

/**
 * Core planning is independent of permissions. Older Codex agents advertise
 * a collaboration_mode select; retain that identity for mixed-version clients.
 */
export const isAcpPlanModeConfigOption = (option: ConfigOptionIdentity): boolean =>
  option.id === LODY_PLAN_MODE_CONFIG_ID ||
  option.id === ACP_BEHAVIOR_PLAN_CONFIG_ID ||
  option.id === ACP_COLLABORATION_MODE_CONFIG_ID ||
  option.category === ACP_COLLABORATION_MODE_CONFIG_ID;

/** Semantic run-config selection, independent of any agent's option ids. */
export type AgentRunConfigSelection = {
  modelId?: string;
  reasoningEffort?: string;
  fastMode?: boolean;
  /** Response speed tier (`'normal' | 'off' | 'fast' | 'ultrafast'`). */
  speedTier?: string;
  planMode?: boolean;
};

/** What the target agent supports, for callers that must pick a valid value. */
export type AgentRunConfigCapabilities = {
  modes: Array<{ id: string; name: string; description?: string }>;
  /** Advertised selector metadata only; never expose current configuration values. */
  configOptions: Array<Omit<AcpConfigOptionSummary, 'currentValue'>>;
  /**
   * `reasoningEffortValues` and `speedTiers` are per model when the agent
   * publishes that breakdown; otherwise they are absent and only the snapshot
   * below applies.
   */
  models: Array<{
    id: string;
    name: string;
    description?: string;
    reasoningEffortValues?: string[];
    speedTiers?: string[];
  }>;
  /**
   * Effort values the agent reported for `measuredForModelId`. Agents rebuild
   * this list on every model switch, so it only describes that one model.
   */
  reasoningEffortValues: string[];
  /** The model `reasoningEffortValues` and `fastMode` were measured under. */
  measuredForModelId?: string;
  fastMode: boolean;
  /** Additional speed tiers measured for `measuredForModelId` (e.g. `['fast', 'ultrafast']`). */
  speedTiers?: string[];
  planMode: boolean;
};

/** Concrete ACP selection: what the CLI dispatches for the turn. */
export type AgentRunConfigResolution = {
  modeId?: string;
  modelId?: string;
  configOptionValues?: Record<string, AcpConfigOptionValue>;
  /**
   * Config option ids this module already validated against the TARGET model.
   * The caller must skip them in its snapshot-based validation, which only
   * knows the probed model's option list and would otherwise reject a value
   * that is valid for the model actually being selected.
   */
  validatedConfigIds?: string[];
  /**
   * Requested controls that could not be verified offline because the agent
   * publishes no per-model breakdown for them. They are dispatched as
   * requested; the runtime reports a visible warning if the agent rejects them.
   */
  unverifiedSelections?: string[];
};

type RunConfigCapabilitySource = Pick<
  AcpCapabilityCacheEntry,
  | 'modes'
  | 'models'
  | 'configOptions'
  | 'modelReasoningEfforts'
  | 'declaredModelControls'
  | 'observedModelConfigOptions'
> &
  Partial<Pick<AcpCapabilityCacheEntry, 'cliType' | 'agentType'>>;

/**
 * Recovers the per-model effort breakdown from a legacy `model[effort]` model
 * list (Codex publishes every model/effort combination there, while its ACP
 * `configOptions` only describe the current model).
 */
export const deriveModelReasoningEffortsFromLegacyModelIds = (
  modelIds: readonly string[]
): Record<string, string[]> | undefined => {
  const efforts: Record<string, string[]> = {};
  for (const modelId of modelIds) {
    const match = /^(?<model>.+?)\[(?<effort>[^[\]]+)\]$/.exec(modelId);
    const model = match?.groups?.['model'];
    const effort = match?.groups?.['effort'];
    if (!model || !effort) {
      continue;
    }
    const existing = efforts[model];
    if (existing) {
      if (!existing.includes(effort)) {
        existing.push(effort);
      }
    } else {
      efforts[model] = [effort];
    }
  }
  return Object.keys(efforts).length > 0 ? efforts : undefined;
};

export const hasAgentRunConfigSelection = (
  selection: AgentRunConfigSelection | undefined
): selection is AgentRunConfigSelection =>
  selection !== undefined &&
  (selection.modelId !== undefined ||
    selection.reasoningEffort !== undefined ||
    selection.fastMode !== undefined ||
    selection.speedTier !== undefined ||
    selection.planMode !== undefined);

const findConfigOption = (
  capability: RunConfigCapabilitySource | undefined,
  predicate: (option: AcpConfigOptionSummary) => boolean
): AcpConfigOptionSummary | undefined => capability?.configOptions?.find(predicate);

const isOnOffSelect = (option: AcpConfigOptionSummary): boolean =>
  option.type === 'select' &&
  option.options.some((value) => value.value === ACP_CONFIG_OPTION_ON_VALUE) &&
  option.options.some((value) => value.value === ACP_CONFIG_OPTION_OFF_VALUE);

const isToggleOption = (option: AcpConfigOptionSummary): boolean =>
  option.type === 'boolean' || isOnOffSelect(option);

export const isSpeedTierSelectOption = (option: AcpConfigOptionSummary): boolean =>
  isAcpFastModeConfigId(option.id) &&
  option.type === 'select' &&
  !isOnOffSelect(option) &&
  option.options.some(
    (value) =>
      value.value === ACP_FAST_MODE_VALUE_FAST || value.value === ACP_FAST_MODE_VALUE_ULTRAFAST
  );

const isCollaborationModeSelect = (option: AcpConfigOptionSummary): boolean =>
  option.type === 'select' &&
  option.options.some((value) => value.value === ACP_COLLABORATION_MODE_DEFAULT_VALUE) &&
  option.options.some((value) => value.value === ACP_COLLABORATION_MODE_PLAN_VALUE);

const toggleValue = (option: AcpConfigOptionSummary, enabled: boolean): AcpConfigOptionValue =>
  option.type === 'boolean'
    ? enabled
    : isSpeedTierSelectOption(option)
      ? enabled
        ? ACP_FAST_MODE_VALUE_FAST
        : ACP_CONFIG_OPTION_OFF_VALUE
      : enabled
        ? ACP_CONFIG_OPTION_ON_VALUE
        : ACP_CONFIG_OPTION_OFF_VALUE;

const speedTierOptionValue = (
  option: AcpConfigOptionSummary,
  tier: NormalizedAcpSpeedTier
): AcpConfigOptionValue => {
  if (tier === ACP_CONFIG_OPTION_OFF_VALUE) {
    return toggleValue(option, false);
  }
  if (tier === ACP_FAST_MODE_VALUE_FAST) {
    return toggleValue(option, true);
  }
  return ACP_FAST_MODE_VALUE_ULTRAFAST;
};

const findFastModeOption = (
  capability: RunConfigCapabilitySource | undefined
): AcpConfigOptionSummary | undefined =>
  findConfigOption(
    capability,
    (option) =>
      isAcpFastModeConfigId(option.id) &&
      (isToggleOption(option) || isSpeedTierSelectOption(option))
  );

const findReasoningEffortOption = (
  capability: RunConfigCapabilitySource | undefined
): AcpConfigOptionSummary | undefined =>
  findConfigOption(
    capability,
    (option) => option.type === 'select' && isAcpThoughtLevelConfigOption(option)
  );

const findPlanModeOption = (
  capability: RunConfigCapabilitySource | undefined
): AcpConfigOptionSummary | undefined =>
  findConfigOption(
    capability,
    (option) => option.id === LODY_PLAN_MODE_CONFIG_ID && option.type === 'boolean'
  ) ??
  findConfigOption(
    capability,
    (option) => option.id === ACP_BEHAVIOR_PLAN_CONFIG_ID && isOnOffSelect(option)
  ) ??
  findConfigOption(
    capability,
    (option) =>
      option.id !== LODY_PLAN_MODE_CONFIG_ID &&
      option.id !== ACP_BEHAVIOR_PLAN_CONFIG_ID &&
      isAcpPlanModeConfigOption(option) &&
      isCollaborationModeSelect(option)
  );

const planModeValue = (option: AcpConfigOptionSummary, enabled: boolean): AcpConfigOptionValue =>
  option.type === 'boolean'
    ? enabled
    : isOnOffSelect(option)
      ? toggleValue(option, enabled)
      : enabled
        ? ACP_COLLABORATION_MODE_PLAN_VALUE
        : ACP_COLLABORATION_MODE_DEFAULT_VALUE;

/**
 * Permission mode that means "plan only", for agents (Claude Code, Kimi) that
 * express planning as a mode instead of a dedicated toggle.
 */
const findPlanPermissionModeId = (
  capability: RunConfigCapabilitySource | undefined
): string | undefined => {
  const modeOption = findConfigOption(
    capability,
    (option) => option.category === 'mode' && option.type === 'select'
  );
  const fromConfigOption = modeOption?.options.find(
    (value) => value.value === ACP_PLAN_PERMISSION_MODE_ID
  )?.value;
  if (fromConfigOption) {
    return fromConfigOption;
  }
  return capability?.modes?.find((mode) => mode.id === ACP_PLAN_PERMISSION_MODE_ID)?.id;
};

/**
 * The capability as the agent described it for `modelId`: the snapshot's own
 * model keeps the snapshot, and another model with an observed option list
 * uses that list. Without an observation the snapshot is returned unchanged.
 */
const forObservedModel = <T extends RunConfigCapabilitySource>(
  capability: T,
  modelId: string | undefined
): { capability: T; observed: boolean } => {
  const resolved = resolveAcpConfigOptionsForModel(
    capability.configOptions,
    capability.observedModelConfigOptions,
    modelId
  );
  return resolved.source === 'observed'
    ? { capability: { ...capability, configOptions: resolved.configOptions }, observed: true }
    : { capability, observed: false };
};

/**
 * Effort values a model accepts: its declaration first, then the legacy
 * per-model map, then the effort option of the model's own observed list.
 * Undefined means unknown; an empty list means the model has no effort control.
 */
export const getAcpModelEffortChoices = (
  capability: RunConfigCapabilitySource,
  modelId: string | undefined
): string[] | undefined => {
  const known = getModelEffortChoices(capability, modelId);
  if (known) return known;
  const target = forObservedModel(capability, modelId);
  if (!target.observed) return undefined;
  return (findReasoningEffortOption(target.capability)?.options ?? []).map((value) => value.value);
};

/** The capability's options as the agent described them for `modelId`. */
export const withAcpConfigOptionsForModel = <T extends RunConfigCapabilitySource>(
  capability: T,
  modelId: string | undefined
): T => forObservedModel(capability, modelId).capability;

const readOptionSpeedTiers = (option: AcpConfigOptionSummary | undefined): string[] => {
  if (!option) return [];
  if (isSpeedTierSelectOption(option)) {
    return option.options
      .map((choice) => choice.value)
      .filter((value) => value !== ACP_CONFIG_OPTION_OFF_VALUE);
  }
  return [ACP_FAST_MODE_VALUE_FAST];
};

/**
 * Additional speed tiers a model supports (e.g. `['fast']`, `['fast', 'ultrafast']`,
 * or `[]` when none). Undefined means unknown.
 */
export const getAcpModelSpeedTiers = (
  capability: RunConfigCapabilitySource,
  modelId: string | undefined
): string[] | undefined => {
  const declared = getDeclaredModelControls(capability, modelId);
  if (declared?.speedTiers !== undefined) return [...declared.speedTiers];
  if (declared?.fastMode !== undefined) {
    return declared.fastMode ? [ACP_FAST_MODE_VALUE_FAST] : [];
  }
  const target = forObservedModel(capability, modelId);
  if (!target.observed) return undefined;
  return readOptionSpeedTiers(findFastModeOption(target.capability));
};

const hasMultiTierSpeedCapability = (
  capability: RunConfigCapabilitySource | undefined,
  snapshotFastOption: AcpConfigOptionSummary | undefined
): boolean => {
  if (snapshotFastOption && isSpeedTierSelectOption(snapshotFastOption)) {
    return true;
  }
  if (
    Object.values(capability?.declaredModelControls ?? {}).some(
      (entry) => entry?.speedTiers !== undefined
    )
  ) {
    return true;
  }
  return Object.values(capability?.observedModelConfigOptions ?? {}).some((options) =>
    options.some(isSpeedTierSelectOption)
  );
};

/**
 * Whether a model has a Fast toggle: its declaration first, then whether its
 * own observed list has one. Undefined means unknown.
 */
export const getAcpModelFastSupport = (
  capability: RunConfigCapabilitySource,
  modelId: string | undefined
): boolean | undefined => {
  const tiers = getAcpModelSpeedTiers(capability, modelId);
  return tiers !== undefined ? tiers.includes(ACP_FAST_MODE_VALUE_FAST) : undefined;
};

/** The model the agent had selected when these capabilities were captured. */
const findCurrentModelId = (
  capability: RunConfigCapabilitySource | undefined
): string | undefined => {
  const modelOption = findConfigOption(
    capability,
    (option) => option.category === 'model' && option.type === 'select'
  );
  return typeof modelOption?.currentValue === 'string' ? modelOption.currentValue : undefined;
};

const listModels = (
  capability: RunConfigCapabilitySource | undefined
): Array<{ id: string; name: string; description?: string }> => {
  const modelOption = findConfigOption(
    capability,
    (option) => option.category === 'model' && option.type === 'select'
  );
  if (modelOption) {
    return modelOption.options.map((value) => ({
      id: value.value,
      name: value.name,
      ...(value.description ? { description: value.description } : {}),
    }));
  }
  return (capability?.models ?? []).map((model) => ({
    id: model.modelId,
    name: model.name,
    ...(model.description ? { description: model.description } : {}),
  }));
};

export const findAcpCapabilityModelName = (
  capability: RunConfigCapabilitySource | undefined,
  modelId: string | undefined
): string | undefined => {
  const target = modelId?.trim();
  if (!target || !capability) return undefined;
  const modelOption = findConfigOption(
    capability,
    (option) => option.category === 'model' && option.type === 'select'
  );
  const optionName = modelOption?.options.find((value) => value.value === target)?.name?.trim();
  if (optionName) return optionName;
  return capability.models?.find((model) => model.modelId === target)?.name?.trim() || undefined;
};

/**
 * Summarizes the run-config choices an agent offers. Used by discovery surfaces
 * (MCP `lody_session_create_options`) so callers can pick valid values instead
 * of guessing option ids.
 */
export const summarizeAgentRunConfigCapabilities = (
  capability: RunConfigCapabilitySource | undefined
): AgentRunConfigCapabilities => {
  const measuredForModelId = findCurrentModelId(capability);
  const snapshotFastOption = findFastModeOption(capability);
  const includeSpeedTiers = hasMultiTierSpeedCapability(capability, snapshotFastOption);
  const declaredMeasuredTiers =
    includeSpeedTiers && capability && measuredForModelId
      ? getAcpModelSpeedTiers(capability, measuredForModelId)
      : undefined;
  const measuredSpeedTiers = includeSpeedTiers
    ? (declaredMeasuredTiers ??
      (snapshotFastOption ? readOptionSpeedTiers(snapshotFastOption) : undefined))
    : undefined;
  return {
    modes: Array.from(
      new Map([
        ...(capability?.modes ?? []).map(
          (mode) =>
            [
              mode.id,
              {
                id: mode.id,
                name: mode.name,
                ...(mode.description ? { description: mode.description } : {}),
              },
            ] as const
        ),
        ...(capability?.configOptions ?? [])
          .filter((option) => option.category === 'mode' && option.type === 'select')
          .flatMap((option) =>
            option.options.map(
              (choice) =>
                [
                  choice.value,
                  {
                    id: choice.value,
                    name: choice.name,
                    ...(choice.description ? { description: choice.description } : {}),
                  },
                ] as const
            )
          ),
      ]).values()
    ),
    configOptions: (capability?.configOptions ?? []).map((option) => ({
      id: option.id,
      name: option.name,
      ...(option.description ? { description: option.description } : {}),
      ...(option.category ? { category: option.category } : {}),
      type: option.type,
      options: option.options.map((choice) => ({
        value: choice.value,
        name: choice.name,
        ...(choice.description ? { description: choice.description } : {}),
      })),
    })),
    models: listModels(capability).map((model) => {
      const efforts = capability ? getAcpModelEffortChoices(capability, model.id) : undefined;
      const speedTiers =
        includeSpeedTiers && capability ? getAcpModelSpeedTiers(capability, model.id) : undefined;
      return {
        ...model,
        ...(efforts ? { reasoningEffortValues: efforts } : {}),
        ...(speedTiers ? { speedTiers } : {}),
      };
    }),
    reasoningEffortValues: (findReasoningEffortOption(capability)?.options ?? []).map(
      (value) => value.value
    ),
    ...(measuredForModelId ? { measuredForModelId } : {}),
    fastMode: snapshotFastOption !== undefined,
    ...(measuredSpeedTiers ? { speedTiers: measuredSpeedTiers } : {}),
    planMode:
      findPlanModeOption(capability) !== undefined ||
      findPlanPermissionModeId(capability) !== undefined,
  };
};

/**
 * Maps a semantic selection onto the target agent's concrete ACP ids.
 *
 * Throws when the agent does not offer the requested control, so an unsupported
 * request fails loudly instead of silently running with different settings.
 *
 * Reasoning effort and fast mode are per MODEL: an agent rebuilds those options
 * every time the model changes, and `configOptions` only ever describes the
 * model that was current at probe time. So effort is validated against the
 * model actually being selected whenever the agent published that breakdown
 * (`modelReasoningEfforts`); the ids validated that way come back in
 * `validatedConfigIds` for the caller to exclude from its snapshot check.
 * What cannot be checked offline is reported in `unverifiedSelections` and
 * dispatched as requested — the runtime surfaces a visible warning if the agent
 * rejects it, rather than silently running with different settings.
 */
export const resolveAgentRunConfigSelection = (
  selection: AgentRunConfigSelection | undefined,
  capability: RunConfigCapabilitySource | undefined
): AgentRunConfigResolution => {
  if (!hasAgentRunConfigSelection(selection)) {
    return {};
  }
  if (!capability) {
    throw new Error(
      'ACP capabilities are unavailable for the selected agent, so model, reasoning effort, fast mode, and plan mode cannot be selected.'
    );
  }

  const configOptionValues: Record<string, AcpConfigOptionValue> = {};
  const validatedConfigIds: string[] = [];
  const unverifiedSelections: string[] = [];
  const probedModelId = findCurrentModelId(capability);
  const targetModelId = selection.modelId ?? probedModelId;
  const switchesModel = targetModelId !== undefined && targetModelId !== probedModelId;
  // The target model's own reported options, when the agent has answered for it.
  const target = forObservedModel(capability, targetModelId);
  let modeId: string | undefined;

  if (selection.reasoningEffort !== undefined) {
    const option = findReasoningEffortOption(target.capability);
    const targetModelEfforts = getAcpModelEffortChoices(capability, targetModelId);
    if (!option && !targetModelEfforts) {
      throw new Error('The selected agent does not offer a reasoning effort option.');
    }
    if (targetModelEfforts?.length === 0) {
      throw new Error(`Model ${targetModelId} does not offer a reasoning effort option.`);
    }
    // The probe may have run on a model without effort; a built-in adapter's
    // own option id is known even then.
    const configId =
      option?.id ??
      getBuiltinModelControlBinding(capability)?.effortConfigId ??
      ACP_REASONING_EFFORT_CONFIG_ID;
    if (targetModelEfforts) {
      if (!targetModelEfforts.includes(selection.reasoningEffort)) {
        throw new Error(
          `Invalid reasoning effort for model ${targetModelId}: ${selection.reasoningEffort}. Allowed values: ${targetModelEfforts.join(', ')}.`
        );
      }
      // Validated against the target model; the caller's snapshot check knows
      // only the probed model's list and could reject a legitimate value.
      validatedConfigIds.push(configId);
    } else if (switchesModel) {
      unverifiedSelections.push(`reasoningEffort=${selection.reasoningEffort}`);
      validatedConfigIds.push(configId);
    }
    configOptionValues[configId] = selection.reasoningEffort;
  }

  if (selection.fastMode !== undefined && selection.speedTier !== undefined) {
    const normalizedTier = normalizeAcpSpeedTierValue(selection.speedTier);
    const tierImpliesFast =
      normalizedTier !== undefined && normalizedTier !== ACP_CONFIG_OPTION_OFF_VALUE;
    if (normalizedTier === undefined || tierImpliesFast !== selection.fastMode) {
      throw new Error(
        `Conflicting fastMode (${String(selection.fastMode)}) and speedTier (${selection.speedTier}) selections.`
      );
    }
  }

  if (selection.speedTier !== undefined) {
    const normalizedTier = normalizeAcpSpeedTierValue(selection.speedTier);
    if (!normalizedTier) {
      throw new Error(
        `Invalid speed tier: ${selection.speedTier}. Allowed values: normal, fast, ultrafast.`
      );
    }
    const option = findFastModeOption(target.capability);
    const declaredTiers = getAcpModelSpeedTiers(capability, targetModelId);
    const builtinFastId = getBuiltinModelControlBinding(capability)?.fastConfigId;
    if (declaredTiers?.length === 0) {
      if (normalizedTier !== ACP_CONFIG_OPTION_OFF_VALUE) {
        throw new Error(`Model ${targetModelId} does not offer ${normalizedTier} speed tier.`);
      }
    } else if (declaredTiers !== undefined) {
      if (
        normalizedTier !== ACP_CONFIG_OPTION_OFF_VALUE &&
        !declaredTiers.includes(normalizedTier)
      ) {
        throw new Error(
          `Model ${targetModelId} does not offer speed tier ${normalizedTier}. Allowed values: normal, ${declaredTiers.join(', ')}.`
        );
      }
      const configId = option?.id ?? builtinFastId;
      if (!configId) {
        throw new Error('The selected agent does not offer a speed tier option.');
      }
      configOptionValues[configId] =
        option !== undefined
          ? speedTierOptionValue(option, normalizedTier)
          : normalizedTier === ACP_CONFIG_OPTION_OFF_VALUE
            ? false
            : normalizedTier === ACP_FAST_MODE_VALUE_ULTRAFAST
              ? ACP_FAST_MODE_VALUE_ULTRAFAST
              : declaredTiers.length > 1
                ? ACP_FAST_MODE_VALUE_FAST
                : true;
      validatedConfigIds.push(configId);
    } else if (option) {
      const snapshotTiers = readOptionSpeedTiers(option);
      if (
        !switchesModel &&
        normalizedTier !== ACP_CONFIG_OPTION_OFF_VALUE &&
        !snapshotTiers.includes(normalizedTier)
      ) {
        throw new Error(
          `Model ${targetModelId ?? 'current'} does not offer speed tier ${normalizedTier}. Allowed values: normal${snapshotTiers.length ? `, ${snapshotTiers.join(', ')}` : ''}.`
        );
      }
      configOptionValues[option.id] = speedTierOptionValue(option, normalizedTier);
      if (switchesModel) {
        validatedConfigIds.push(option.id);
        unverifiedSelections.push(`speedTier=${selection.speedTier}`);
      }
    } else {
      throw new Error('The selected agent does not offer a speed tier option.');
    }
  } else if (selection.fastMode !== undefined) {
    const option = findFastModeOption(target.capability);
    // A declaration decides; otherwise the target model's own list does.
    const declaredFast = getAcpModelFastSupport(capability, targetModelId);
    const builtinFastId = getBuiltinModelControlBinding(capability)?.fastConfigId;
    if (declaredFast === false) {
      // Off on a model without Fast is already the case; nothing to send.
      if (selection.fastMode) throw new Error(`Model ${targetModelId} does not offer fast mode.`);
    } else if (option) {
      configOptionValues[option.id] = toggleValue(option, selection.fastMode);
      if (declaredFast) validatedConfigIds.push(option.id);
    } else if (declaredFast && builtinFastId) {
      // The probed model lacked Fast, but the target model declares it.
      configOptionValues[builtinFastId] = selection.fastMode;
      validatedConfigIds.push(builtinFastId);
    } else {
      throw new Error('The selected agent does not offer a fast mode option.');
    }
    if (switchesModel && declaredFast === undefined) {
      // Agents drop the fast toggle entirely for models that lack fast support,
      // and this agent declared nothing about the target model.
      unverifiedSelections.push(`fastMode=${selection.fastMode}`);
    }
  }

  if (selection.planMode !== undefined) {
    const option = findPlanModeOption(target.capability);
    if (option) {
      configOptionValues[option.id] = planModeValue(option, selection.planMode);
    } else if (selection.planMode) {
      const planModeId = findPlanPermissionModeId(capability);
      if (!planModeId) {
        throw new Error('The selected agent does not offer a plan mode.');
      }
      modeId = planModeId;
    }
  }

  return {
    ...(modeId ? { modeId } : {}),
    ...(selection.modelId !== undefined ? { modelId: selection.modelId } : {}),
    ...(Object.keys(configOptionValues).length > 0 ? { configOptionValues } : {}),
    ...(validatedConfigIds.length > 0 ? { validatedConfigIds } : {}),
    ...(unverifiedSelections.length > 0 ? { unverifiedSelections } : {}),
  };
};
