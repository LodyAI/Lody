import { useTranslation } from 'react-i18next';
import {
  getAcpCapabilityCacheKey,
  hasAntigravitySkipPermissions,
  normalizeLegacyScheduleAgent,
} from '@lody/shared';
import type {
  AcpConfigOptionValue,
  AgentConfigMeta,
  MachineLegacyMetaFields,
  MachineMeta,
} from '@lody/shared';
import { useAcpSelectorOptions } from '@/hooks/use-acp-selector-options';
import type { AgentRunRef } from '@/components/shared/agent-run-ref';
import {
  DesktopPermissionModeButton,
  DesktopRunConfigMenu,
} from '@/components/sessions/desktop-run-config-menu';
import {
  reconcileScheduleAgentRunRef,
  seedScheduleAgentRunRef,
} from './schedule-agent-defaults';

/**
 * The composer's own Agent controls — the run-config menu (Agent, model,
 * reasoning, plan, fast) and the permission button — bound to a schedule's
 * `AgentRunRef` on one machine.
 *
 * Picking an Agent seeds it the way the chat landing does
 * (`seedScheduleAgentRunRef`): the controls show a complete choice, permission
 * included, which the person can read and change before saving.
 */
export function ScheduleAgentControls({
  machine,
  agentConfigs,
  value,
  onChange,
  disabledReason,
}: {
  machine: (MachineMeta & MachineLegacyMetaFields) | undefined;
  /** Agents on `machine`, the only ones a schedule there can run. */
  agentConfigs: readonly AgentConfigMeta[];
  value: AgentRunRef | null;
  onChange: (next: AgentRunRef) => void;
  /** Read-only schedule, or no machine chosen yet. */
  disabledReason?: string;
}) {
  const { t } = useTranslation();
  const selected = agentConfigs.find((config) => config.id === value?.agentConfigId);
  const optionValues = value
    ? normalizeLegacyScheduleAgent(
        value,
        machine?.acpCapabilities?.[getAcpCapabilityCacheKey(value.agentConfigId)]?.configOptions
      ).configOptionValues
    : undefined;
  const options = useAcpSelectorOptions(
    selected
      ? {
          configId: selected.id,
          cliType: selected.cliType,
          agentType: selected.agentType,
          selectedModeId: value?.modeId,
          selectedModelId: value?.modelId,
          configOptionValues: optionValues,
          runtimeOverrides: selected.runtimeOverrides,
          machine: machine ?? null,
        }
      : undefined
  );
  const patch = (next: Partial<AgentRunRef>) => {
    if (value) onChange({ ...value, ...next });
  };
  const patchOption = (configId: string, optionValue: AcpConfigOptionValue) => {
    if (!value) return;
    const next: AgentRunRef = {
      ...value,
      configOptionValues: { ...(value.configOptionValues ?? {}), [configId]: optionValue },
    };
    const isModelOption = options.configOptionSelectors.some(
      (selector) => selector.configId === configId && selector.category === 'model'
    );
    onChange(isModelOption ? reconcileScheduleAgentRunRef(next, selected, machine) : next);
  };
  const editable = !disabledReason;
  const skipPermissionsActive = hasAntigravitySkipPermissions(selected);

  return (
    <>
      <DesktopRunConfigMenu
        agentSelection={
          selected && machine ? { agentId: selected.id, machineId: machine.id } : null
        }
        allowedMachineIds={machine ? [machine.id] : []}
        availableAgentConfigs={agentConfigs}
        showAgentNameInTrigger
        emptyAgentLabel={t('agentRunConfig.chooseAgent', 'Choose agent')}
        disabledReason={disabledReason}
        onAgentConfigChange={
          editable
            ? (selection) => {
                const config = agentConfigs.find((entry) => entry.id === selection.agentId);
                // Like the chat landing, a newly picked Agent arrives with its
                // remembered model, options and permission.
                if (config) onChange(seedScheduleAgentRunRef(config, machine));
              }
            : undefined
        }
        modelOptions={options.modelOptions}
        selectedModelId={value?.modelId ?? options.defaultModelId ?? null}
        onModelChange={
          editable
            ? (modelId) => {
                if (value)
                  onChange(reconcileScheduleAgentRunRef({ ...value, modelId }, selected, machine));
              }
            : undefined
        }
        configOptionSelectors={options.configOptionSelectors}
        configOptionValues={optionValues}
        onConfigOptionChange={editable ? patchOption : undefined}
        modeOptions={options.modeOptions}
        selectedModeId={value?.modeId ?? null}
        skipPermissionsActive={skipPermissionsActive}
      />
      {selected ? (
        <DesktopPermissionModeButton
          modeOptions={options.modeOptions}
          selectedModeId={value?.modeId ?? null}
          onModeChange={editable ? (modeId) => patch({ modeId }) : undefined}
          configOptionSelectors={options.configOptionSelectors}
          configOptionValues={optionValues}
          onConfigOptionChange={editable ? patchOption : undefined}
          skipPermissionsActive={skipPermissionsActive}
        />
      ) : null}
    </>
  );
}
