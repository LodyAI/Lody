import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import {
  buildAcpSelectorOptions,
  type AcpSelectorOptions,
  type AcpSelectorTarget,
} from '@/components/shared/acp-selector-options';
import { localizeAcpSelectorOptions } from '@/lib/acp-selector-i18n';

/**
 * Hook that builds ACP selector options for the given target.
 *
 * Labels for ids defined by Lody's own adapters (builtin Claude, Codex, Kimi,
 * Pi, DeepSeek Harness, Grok) and by Lody itself are localized by id; unknown
 * ids — registry/custom agents, dynamic providers, model names — keep the
 * agent-reported text verbatim. See `lib/acp-selector-i18n.ts`.
 */
export function useAcpSelectorOptions(target?: AcpSelectorTarget): AcpSelectorOptions {
  const { t } = useTranslation();
  const targetConfigId = target?.configId;
  const targetCliType = target?.cliType;
  const targetAgentType = target?.agentType;
  const targetSelectedModeId = target?.selectedModeId;
  const targetSelectedModelId = target?.selectedModelId;
  const targetConfigOptionValues = target?.configOptionValues;
  const targetRuntimeOverrides = target?.runtimeOverrides;
  const targetMachine = target?.machine;

  return useMemo(() => {
    const options = buildAcpSelectorOptions(
      targetCliType && targetAgentType
        ? {
            configId: targetConfigId,
            cliType: targetCliType,
            agentType: targetAgentType,
            selectedModeId: targetSelectedModeId,
            selectedModelId: targetSelectedModelId,
            configOptionValues: targetConfigOptionValues,
            runtimeOverrides: targetRuntimeOverrides,
            machine: targetMachine,
          }
        : undefined
    );
    return localizeAcpSelectorOptions(options, t, {
      cliType: targetCliType,
      agentType: targetAgentType,
    });
  }, [
    targetConfigId,
    targetMachine,
    targetAgentType,
    targetCliType,
    targetConfigOptionValues,
    targetRuntimeOverrides,
    targetSelectedModeId,
    targetSelectedModelId,
    t,
  ]);
}
