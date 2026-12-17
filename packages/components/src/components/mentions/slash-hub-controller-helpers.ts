import type { TFunction } from 'i18next';
import {
  bindAgentRoleTarget,
  getAgentRoleTargets,
  getAgentRoleTargetMentionSlug,
  formatAgentRoleMentionValue,
  type AgentConfigMeta,
  type AgentRole,
  type AgentRoleAvailability,
  type LodyMachinePresenceResources,
  type MachineId,
  type MachineViewMeta,
} from '@lody/shared';
import {
  resolveConfigOptionValue,
  resolveOnOffConfigOptionEnabled,
  resolvePlanModeSelectorEnabled,
  toggleOnOffConfigOptionValue,
  togglePlanModeSelectorValue,
  type AcpConfigOptionSelector,
  type AcpConfigOptionValue,
  type AcpSelectConfigOptionSelector,
} from '@/components/shared/acp-selector-options';
import type { AcpSessionSelectOption } from '@/components/shared/acp-session-select';
import type { AgentSelection } from '@/components/shared/agent-selector';
import { orderAcpConfigOptionSelectors } from '@/lib/acp-selector-order';
import { resolvePermissionModeFace } from '@/lib/permission-mode-face';
import { resolveAgentConfigQuotaSummary } from '@/lib/session-usage';
import type {
  SlashHubAgentOption,
  SlashHubController,
  SlashHubDynamicSelect,
  SlashHubDynamicToggle,
  SlashHubRoleItem,
} from './slash-hub-types';

/** Short provider name for inline machine quota summary (e.g. `Claude 78% · Codex 14%`). */
function shortAgentDisplayName(config: Pick<AgentConfigMeta, 'name' | 'agentType'>): string {
  const name = config.name.trim();
  const firstWord = name.split(/\s+/)[0];
  return firstWord && firstWord.length <= 12 ? firstWord : name;
}

export function buildMachineAgentQuotaSummaryText({
  machine,
  configs,
}: {
  machine: MachineViewMeta | null | undefined;
  configs: readonly AgentConfigMeta[];
}): string | null {
  if (!machine) return null;
  const parts: string[] = [];
  const seen = new Set<string>();
  for (const config of configs) {
    if (config.machineId !== machine.id) continue;
    const summary = resolveAgentConfigQuotaSummary({ config, machine, modelId: null });
    const weekly = summary?.weekly;
    if (!weekly) continue;
    const label = shortAgentDisplayName(config);
    if (seen.has(label.toLowerCase())) continue;
    seen.add(label.toLowerCase());
    parts.push(`${label} ${Math.round(weekly.remainingPercent)}%`);
    if (parts.length >= 2) break;
  }
  return parts.length > 0 ? parts.join(' · ') : null;
}

export function buildSlashHubAgentOptions({
  agentConfigs,
  agentSelection,
  machineMetaMap,
  onlineMachineResources,
  selectedModelId,
}: {
  agentConfigs: readonly AgentConfigMeta[];
  agentSelection: AgentSelection | null;
  machineMetaMap: ReadonlyMap<MachineId, MachineViewMeta>;
  onlineMachineResources: ReadonlyMap<MachineId, LodyMachinePresenceResources>;
  selectedModelId: string | null;
}): SlashHubAgentOption[] {
  return agentConfigs.map((config) => {
    const selected =
      config.id === agentSelection?.agentId && config.machineId === agentSelection?.machineId;
    const machine = machineMetaMap.get(config.machineId);
    const quotaSummary = resolveAgentConfigQuotaSummary({
      config,
      machine,
      modelId: selected ? selectedModelId : null,
    });
    return {
      config,
      selected,
      machineName: machine?.name ?? null,
      machineResources: onlineMachineResources.get(config.machineId) ?? null,
      quotaSummary,
    };
  });
}

export function buildSlashHubRoleItems({
  surface,
  roles,
  currentMachineId,
  agentConfigs,
  machineMetaMap,
  onlineMachineResources,
  resolveAvailability,
  t,
}: {
  surface: 'new-chat' | 'session';
  roles: readonly AgentRole[];
  currentMachineId: MachineId | null;
  agentConfigs: readonly AgentConfigMeta[];
  machineMetaMap: ReadonlyMap<MachineId, MachineViewMeta>;
  onlineMachineResources: ReadonlyMap<MachineId, LodyMachinePresenceResources>;
  resolveAvailability: (role: AgentRole) => AgentRoleAvailability;
  t: TFunction;
}): SlashHubRoleItem[] {
  const configByMachineAndId = new Map(
    agentConfigs.map((cfg) => [`${cfg.machineId}:${cfg.id}`, cfg])
  );
  const items: SlashHubRoleItem[] = [];

  for (const role of roles) {
    const targets = getAgentRoleTargets(role);
    const isMultiMachine = targets.length > 1;
    // If the role targets the current machine, emit that target first; also emit other targets
    // so cross-machine switching (new chat) and low-priority disabled rows (existing session) work.
    const sortedTargets = [...targets].sort((left, right) => {
      const leftCurrent = left.machineId === currentMachineId ? 0 : 1;
      const rightCurrent = right.machineId === currentMachineId ? 0 : 1;
      return leftCurrent - rightCurrent;
    });

    for (const target of sortedTargets) {
      const boundRole = bindAgentRoleTarget(role, target.machineId) ?? {
        ...role,
        machineId: target.machineId,
        agentConfigId: target.agentConfigId,
        runConfig: target.runConfig,
      };
      const machine = machineMetaMap.get(target.machineId);
      const machineName = machine?.name ?? target.machineId;
      const agentConfig =
        configByMachineAndId.get(`${target.machineId}:${target.agentConfigId}`) ?? null;
      const isCrossMachine = Boolean(currentMachineId && target.machineId !== currentMachineId);
      const availability = resolveAvailability(boundRole);
      const baseAvailable = availability.kind === 'available';

      // In existing sessions, cross-machine Roles are visible (dimmed/disabled) and sorted low-priority.
      const selectable = surface === 'new-chat' ? baseAvailable : baseAvailable && !isCrossMachine;

      let unavailableReason: string | null = null;
      if (!selectable) {
        if (surface === 'session' && isCrossMachine) {
          unavailableReason = t(
            'slashHub.role.differentMachineUnavailable',
            'Different machine (unavailable)'
          );
        } else if (availability.kind === 'unavailable') {
          unavailableReason = t('slashHub.role.unavailable', 'Unavailable');
        }
      }

      const quotaSummary = agentConfig
        ? resolveAgentConfigQuotaSummary({
            config: agentConfig,
            machine,
            modelId: boundRole.runConfig.modelId ?? null,
          })
        : null;

      const mentionSlug = getAgentRoleTargetMentionSlug({
        roleName: role.name,
        alias: target.alias,
        machineName,
        multiTarget: isMultiMachine,
      });
      const mentionValue = formatAgentRoleMentionValue(
        role.id,
        isMultiMachine ? target.machineId : undefined
      );

      items.push({
        role: boundRole,
        machineId: target.machineId,
        machineName,
        machineResources: onlineMachineResources.get(target.machineId) ?? null,
        agentConfig,
        modelLabel: boundRole.runConfig.modelId ?? null,
        reasoningLabel: null,
        quotaSummary,
        selectable,
        isCrossMachine,
        unavailableReason,
        mentionInsertText: mentionSlug ? `@${mentionSlug}` : null,
        mentionValue,
      });
    }
  }

  return items.sort(
    (left, right) =>
      Number(!left.selectable) - Number(!right.selectable) ||
      Number(left.isCrossMachine) - Number(right.isCrossMachine) ||
      left.role.name.localeCompare(right.role.name)
  );
}

/**
 * Extracts Model / Reasoning / Permission / Plan / Fast / dynamic ACP config options
 * from the composer's live ACP selector state for `SlashHubController`.
 */
export function buildSlashHubRunConfigParts({
  modelOptions,
  selectedModelId,
  onModelChange,
  modeOptions,
  selectedModeId,
  onModeChange,
  configOptionSelectors,
  configOptionValues,
  onConfigOptionChange,
  permissionLockedByRole = false,
  presetLocked = false,
}: {
  modelOptions: readonly AcpSessionSelectOption[];
  selectedModelId: string | null;
  onModelChange?: (value: string) => void;
  modeOptions: readonly AcpSessionSelectOption[];
  selectedModeId: string | null;
  onModeChange?: (value: string) => void;
  configOptionSelectors: AcpConfigOptionSelector[];
  configOptionValues?: Record<string, AcpConfigOptionValue>;
  onConfigOptionChange?: (configId: string, value: AcpConfigOptionValue) => void;
  permissionLockedByRole?: boolean;
  presetLocked?: boolean;
}): Pick<
  SlashHubController,
  'model' | 'reasoning' | 'permission' | 'plan' | 'fast' | 'dynamicSelects' | 'dynamicToggles'
> {
  const {
    modelSelectors,
    interactionModeSelectors,
    thoughtLevelSelectors,
    speedTierSelectors,
    planModeSelectors,
    fastModeSelectors,
    toggleSelectors,
    otherSelectors,
  } = orderAcpConfigOptionSelectors(configOptionSelectors);

  // Model
  const modelConfigSelector: AcpSelectConfigOptionSelector | undefined = modelSelectors[0];
  const modelPickerOptions =
    modelOptions.length > 0 ? modelOptions : (modelConfigSelector?.options ?? []);
  const modelValue: string | null =
    modelOptions.length > 0
      ? selectedModelId
      : modelConfigSelector
        ? ((resolveConfigOptionValue(
            modelConfigSelector,
            configOptionValues?.[modelConfigSelector.configId]
          ) as string) ?? null)
        : null;
  const modelLabel =
    modelPickerOptions.find((opt) => opt.value === modelValue)?.label ?? modelValue;

  const model: SlashHubController['model'] =
    modelPickerOptions.length > 0
      ? {
          currentId: modelValue,
          currentLabel: modelLabel,
          options: modelPickerOptions,
          onSelect: (value: string) => {
            if (modelOptions.length > 0) {
              onModelChange?.(value);
            } else if (modelConfigSelector) {
              onConfigOptionChange?.(modelConfigSelector.configId, value as AcpConfigOptionValue);
            }
          },
        }
      : undefined;

  // Reasoning
  const thinkingSelector = thoughtLevelSelectors.find(
    (s): s is AcpSelectConfigOptionSelector => s.type === 'select'
  );
  const thinkingValue = thinkingSelector
    ? ((resolveConfigOptionValue(
        thinkingSelector,
        configOptionValues?.[thinkingSelector.configId]
      ) as string) ?? null)
    : null;
  const thinkingLabel =
    thinkingSelector?.options.find((opt) => opt.value === thinkingValue)?.label ?? thinkingValue;
  const reasoning: SlashHubController['reasoning'] = thinkingSelector
    ? {
        configId: thinkingSelector.configId,
        label: thinkingSelector.label,
        currentValue: thinkingValue,
        currentLabel: thinkingLabel,
        options: thinkingSelector.options,
        onSelect: (value: string) =>
          onConfigOptionChange?.(thinkingSelector.configId, value as AcpConfigOptionValue),
      }
    : undefined;

  // Permission
  const permissionFace = resolvePermissionModeFace({
    modeOptions,
    selectedModeId,
    configOptionSelectors,
    configOptionValues,
  });
  const permission: SlashHubController['permission'] =
    permissionFace.options.length > 0
      ? {
          currentValue: permissionFace.value,
          currentLabel: permissionFace.label,
          lockedByRole: permissionLockedByRole,
          options: permissionFace.options,
          onSelect: (value: string) => {
            if (permissionFace.source?.kind === 'configOption') {
              onConfigOptionChange?.(
                permissionFace.source.configId,
                value as AcpConfigOptionValue
              );
            } else {
              onModeChange?.(value);
            }
          },
        }
      : undefined;

  // Plan & Fast toggles
  const planSelector = planModeSelectors[0];
  const plan: SlashHubController['plan'] = planSelector
    ? {
        enabled: resolvePlanModeSelectorEnabled(
          planSelector,
          configOptionValues?.[planSelector.configId]
        ),
        onToggle: () =>
          onConfigOptionChange?.(
            planSelector.configId,
            togglePlanModeSelectorValue(planSelector, configOptionValues?.[planSelector.configId])
          ),
      }
    : undefined;

  const fastSelector = fastModeSelectors[0];
  const fast: SlashHubController['fast'] = fastSelector
    ? {
        enabled: resolveOnOffConfigOptionEnabled(
          fastSelector,
          configOptionValues?.[fastSelector.configId]
        ),
        onToggle: () =>
          onConfigOptionChange?.(
            fastSelector.configId,
            toggleOnOffConfigOptionValue(fastSelector, configOptionValues?.[fastSelector.configId])
          ),
      }
    : undefined;

  // Dynamic selects (interaction modes, speed tiers, extra selects)
  const dynamicSelects: SlashHubDynamicSelect[] = [];
  const extraSelects: AcpSelectConfigOptionSelector[] = [
    ...interactionModeSelectors,
    ...speedTierSelectors,
    ...otherSelectors.filter(
      (selector): selector is AcpSelectConfigOptionSelector => selector.type === 'select'
    ),
  ];
  for (const selector of extraSelects) {
    const currentValue =
      (resolveConfigOptionValue(selector, configOptionValues?.[selector.configId]) as string) ??
      null;
    const currentLabel =
      selector.options.find((opt) => opt.value === currentValue)?.label ?? currentValue;
    dynamicSelects.push({
      configId: selector.configId,
      label: selector.label,
      currentValue,
      currentLabel,
      locked: selector.configId === 'agent_preset' && presetLocked,
      options: selector.options,
      onSelect: (value: string) =>
        onConfigOptionChange?.(selector.configId, value as AcpConfigOptionValue),
    });
  }

  // Dynamic toggles
  const dynamicToggles: SlashHubDynamicToggle[] = toggleSelectors.map((selector) => ({
    configId: selector.configId,
    label: selector.label,
    enabled: resolveOnOffConfigOptionEnabled(selector, configOptionValues?.[selector.configId]),
    onToggle: () =>
      onConfigOptionChange?.(
        selector.configId,
        toggleOnOffConfigOptionValue(selector, configOptionValues?.[selector.configId])
      ),
  }));

  return {
    model,
    reasoning,
    permission,
    plan,
    fast,
    dynamicSelects,
    dynamicToggles,
  };
}
