import {
  getAcpCapabilityCacheKey,
  isBotRunConfigOptionKey,
  isSupportedBotAgentConfig,
  machineSupportsSessionAgentSwitch,
  normalizeBotRunConfig,
  resolveSessionDefaultConfigOptionValues,
  updateBotRunConfig,
  type AcpCommandSummary,
  type AgentConfigId,
  type AgentConfigMeta,
  type AgentSessionDefaults,
  type BotId,
  type BotRunConfig,
  type BotRunConfigUpdate,
  type MachineId,
  type SessionMeta,
  type WorkspaceBot,
} from '@lody/shared';
import { useAtomValue } from 'jotai';
import { useCallback, useMemo, useRef, useState } from 'react';
import { getAgentConfigsByMachineAtomFamily } from '@/atoms/agents';
import type { WorkspaceRuntime } from '@/atoms/runtime';
import { resolveNativeSteerSupport } from '@/components/sessions/message-queue/queued-message-steer';
import {
  isFastModeSelector,
  isSpeedTierSelector,
  isThoughtLevelSelector,
  resolveConfigOptionValue,
  resolveOnOffConfigOptionEnabled,
  type AcpConfigOptionSelector,
  type AcpConfigOptionValue,
  type AcpSelectConfigOptionSelector,
} from '@/components/shared/acp-selector-options';
import { useSessionAcpSelectorContext } from '@/hooks/use-session-acp-selector-context';
import { useResolvedAcpSessionConfigSelection } from '@/hooks/use-acp-session-config-selection';
import { useWorkspaceBotActions } from '@/hooks/use-workspace-bots-catalog';
import { orderAcpConfigOptionSelectors } from '@/lib/acp-selector-order';
import {
  buildAcpSessionConfigCandidates,
  EMPTY_ACP_SESSION_USER_CONFIG_EDITS,
  findGenericModelSelector,
  overlayFlatAcpSessionConfigPreferences,
  type AcpSessionConfigPreferences,
} from '@/lib/acp-session-config-selection';
import { encryptedRemoteSteerAvailable } from '@/lib/encrypted-machine-controls';
import type { ComposerAgentState, TurnSendAgentPlan } from '@/lib/session-agent-switch';
import { toast } from '@/lib/toast';

/**
 * Whether an already-bound `WorkspaceBot.agentConfigId` target is allowed to
 * remain bound on Bot chat/reset flows. Production strictly requires Lody Agent
 * (`builtin:sorbet`); unpackaged desktop E2E (`window.__LODY_E2E__ === true`)
 * additionally preserves scripted `custom-e2e-*` agents seeded by `seedBot`.
 */
export function isBotBoundAgentConfigAllowed(
  config: Pick<AgentConfigMeta, 'cliType' | 'agentType'> | null | undefined
): boolean {
  if (isSupportedBotAgentConfig(config)) return true;
  return (
    typeof window !== 'undefined' &&
    window.__LODY_E2E__ === true &&
    config?.cliType === 'custom' &&
    typeof config.agentType === 'string' &&
    config.agentType.startsWith('custom-e2e-')
  );
}

/**
 * Restricts ACP config option selectors exposed in Bot surfaces to model,
 * thinking/reasoning, and model speed controls (omitting permission modes,
 * plan toggles, interaction modes, and unrelated agent toggles).
 */
export function filterBotConfigOptionSelectors(
  selectors: readonly AcpConfigOptionSelector[]
): AcpConfigOptionSelector[] {
  return selectors.filter(
    (selector) =>
      (selector.category === 'model' && selector.type === 'select') ||
      isThoughtLevelSelector(selector) ||
      isSpeedTierSelector(selector) ||
      isFastModeSelector(selector)
  );
}

/**
 * Keeps only Bot-allowed model/thinking/speed keys (plus an optional generic
 * model selector key) when dispatching or displaying Bot run config values.
 */
export function pickBotConfigOptionValues(
  values: Record<string, AcpConfigOptionValue> | undefined,
  genericModelConfigId?: string | null
): Record<string, AcpConfigOptionValue> {
  if (!values) return {};
  const filtered: Record<string, AcpConfigOptionValue> = {};
  for (const [key, value] of Object.entries(values)) {
    if (isBotRunConfigOptionKey(key) || (genericModelConfigId && key === genericModelConfigId)) {
      filtered[key] = value;
    }
  }
  return filtered;
}

/**
 * Builds the authoritative ACP preference baseline for a Bot from the bound
 * Lody Agent provider's synced `sessionDefaults` overlaid with `WorkspaceBot.runConfig`.
 *
 * Deliberately excludes browser-local `localStorage` drafts and historical main
 * chat turns so UI, main chat, Feishu, GitHub, and scheduled runs always agree.
 */
export function buildBotRunConfigPreferences(
  providerSessionDefaults: AgentSessionDefaults | undefined,
  rawBotRunConfig: BotRunConfig | undefined
): AcpSessionConfigPreferences {
  const botRunConfig = normalizeBotRunConfig(rawBotRunConfig);
  const providerModelId =
    providerSessionDefaults?.modelId ??
    (typeof providerSessionDefaults?.configOptionValues?.model === 'string'
      ? providerSessionDefaults.configOptionValues.model
      : undefined);
  const effectiveModelId = botRunConfig?.modelId ?? providerModelId;

  const providerResolved = resolveSessionDefaultConfigOptionValues(
    providerSessionDefaults,
    effectiveModelId
  );
  const providerConfigValues: Record<string, AcpConfigOptionValue> = {};
  for (const [key, value] of Object.entries(providerResolved)) {
    if (isBotRunConfigOptionKey(key)) {
      providerConfigValues[key] = value;
    }
  }
  if (providerModelId) {
    providerConfigValues.model = providerModelId;
  }

  let providerModelConfigOptions:
    | Record<string, Record<string, AcpConfigOptionValue>>
    | undefined;
  if (providerSessionDefaults?.modelConfigOptionValues) {
    const filteredModels: Record<string, Record<string, AcpConfigOptionValue>> = {};
    for (const [modelId, entries] of Object.entries(
      providerSessionDefaults.modelConfigOptionValues
    )) {
      const modelEntries: Record<string, AcpConfigOptionValue> = {};
      for (const [key, value] of Object.entries(entries)) {
        if (isBotRunConfigOptionKey(key)) {
          modelEntries[key] = value;
        }
      }
      if (Object.keys(modelEntries).length > 0) {
        filteredModels[modelId] = modelEntries;
      }
    }
    if (Object.keys(filteredModels).length > 0) {
      providerModelConfigOptions = filteredModels;
    }
  }

  const basePreferences: AcpSessionConfigPreferences = {
    ...(providerModelId ? { modelId: providerModelId } : {}),
    ...(Object.keys(providerConfigValues).length > 0
      ? { configOptionValues: providerConfigValues }
      : {}),
    ...(providerModelConfigOptions ? { modelConfigOptionValues: providerModelConfigOptions } : {}),
  };

  if (!botRunConfig) {
    return basePreferences;
  }

  const overlayConfigValues: Record<string, AcpConfigOptionValue> = {
    ...(botRunConfig.configOptionValues ?? {}),
    ...(botRunConfig.modelId ? { model: botRunConfig.modelId } : {}),
  };
  return overlayFlatAcpSessionConfigPreferences(basePreferences, {
    ...(botRunConfig.modelId ? { modelId: botRunConfig.modelId } : {}),
    ...(Object.keys(overlayConfigValues).length > 0
      ? { configOptionValues: overlayConfigValues }
      : {}),
  });
}

/** Formats a compact human-readable label (e.g. `Claude Sonnet 4.6 · High`) for read-only displays. */
export function formatBotRunConfigSummary(input: {
  readonly modelLabel: string | null;
  readonly thinkingLabel: string | null;
  readonly speedLabel?: string | null;
}): string | null {
  const parts = [input.modelLabel, input.thinkingLabel, input.speedLabel]
    .map((part) => part?.trim())
    .filter((part): part is string => Boolean(part));
  return parts.length > 0 ? parts.join(' · ') : null;
}

type PendingBotRunConfigOverride = {
  readonly botId: BotId;
  readonly targetRevision: number;
  readonly runConfig: BotRunConfig | undefined;
};

export interface UseBotRunConfigOptions {
  readonly bot: WorkspaceBot | null | undefined;
  readonly machineId: MachineId | null | undefined;
  readonly agentConfigId?: AgentConfigId | null;
  readonly session?: Pick<
    SessionMeta,
    'id' | 'machineId' | 'agentConfigId' | 'cliType' | 'agentType' | 'acpSessionId'
  > | null;
  readonly runtime?: Pick<WorkspaceRuntime, 'contentMode' | 'protectedRpcAvailable'> | null;
  readonly canManage?: boolean;
  readonly sessionCommands?: AcpCommandSummary[];
  readonly allowNativeSteer?: boolean;
}

/**
 * Resolves a Bot's locked Lody Agent target, filtered model/thinking/speed
 * selectors, active labels, and Workspace Flock persistence handlers so quick
 * switches in Bot chat apply immediately across every Bot surface and channel.
 */
export function useBotRunConfig({
  bot,
  machineId,
  agentConfigId,
  session,
  runtime,
  canManage = false,
  sessionCommands,
  allowNativeSteer = true,
}: UseBotRunConfigOptions) {
  const { upsert: upsertBot } = useWorkspaceBotActions();
  const effectiveMachineId = bot?.machineId ?? machineId ?? session?.machineId ?? null;
  const machineAgentConfigs = useAtomValue(
    getAgentConfigsByMachineAtomFamily(effectiveMachineId ?? undefined)
  );

  const preferredAgentConfigId = bot?.agentConfigId ?? agentConfigId ?? session?.agentConfigId;
  const committedAgentConfig = useMemo<AgentConfigMeta | undefined>(() => {
    if (preferredAgentConfigId) {
      const exact = machineAgentConfigs.find(
        (cfg) => cfg.id === preferredAgentConfigId && isBotBoundAgentConfigAllowed(cfg)
      );
      if (exact) return exact;
    }
    return machineAgentConfigs.find((cfg) => isSupportedBotAgentConfig(cfg));
  }, [machineAgentConfigs, preferredAgentConfigId]);

  const effectiveAgentConfigId = committedAgentConfig?.id ?? preferredAgentConfigId ?? undefined;
  const effectiveCliType = committedAgentConfig?.cliType ?? session?.cliType ?? 'builtin';
  const effectiveAgentType = committedAgentConfig?.agentType ?? session?.agentType ?? 'sorbet';

  const [pendingOverride, setPendingOverride] = useState<PendingBotRunConfigOverride | null>(null);
  const activePending =
    pendingOverride &&
    bot &&
    pendingOverride.botId === bot.id &&
    bot.revision < pendingOverride.targetRevision
      ? pendingOverride
      : null;
  const effectiveBotRunConfig = activePending ? activePending.runConfig : bot?.runConfig;

  const preferences = useMemo(
    () => buildBotRunConfigPreferences(committedAgentConfig?.sessionDefaults, effectiveBotRunConfig),
    [committedAgentConfig?.sessionDefaults, effectiveBotRunConfig]
  );

  const selectionInputs = useMemo(
    () => ({
      edits: EMPTY_ACP_SESSION_USER_CONFIG_EDITS,
      preferences,
      runtimePreferences: null,
    }),
    [preferences]
  );
  const candidates = useMemo(
    () => buildAcpSessionConfigCandidates(selectionInputs),
    [selectionInputs]
  );

  const {
    availableCommands,
    capabilityAuthority,
    modelOptions,
    selectorOptions,
    sessionMachine,
  } = useSessionAcpSelectorContext({
    machineId: effectiveMachineId,
    configId: effectiveAgentConfigId,
    cliType: effectiveCliType,
    agentType: effectiveAgentType,
    selectedModeId: null,
    selectedModelId: candidates.modelId,
    configOptionValues: candidates.configOptionValues,
    sessionCommands,
  });

  const resolved = useResolvedAcpSessionConfigSelection(selectionInputs, selectorOptions, {
    cliType: effectiveCliType,
    agentType: effectiveAgentType,
  });

  const botConfigOptionSelectors = useMemo(
    () => filterBotConfigOptionSelectors(resolved.configOptionSelectors),
    [resolved.configOptionSelectors]
  );
  const genericModelSelector = useMemo(
    () => findGenericModelSelector(modelOptions, botConfigOptionSelectors),
    [botConfigOptionSelectors, modelOptions]
  );
  const genericModelConfigId = genericModelSelector?.configId ?? null;
  const botConfigOptionValues = useMemo(
    () => pickBotConfigOptionValues(resolved.configOptionValues, genericModelConfigId),
    [genericModelConfigId, resolved.configOptionValues]
  );

  const effectiveSelectedModelId = useMemo(() => {
    if (modelOptions.length > 0) return resolved.selectedModelId;
    if (genericModelSelector) {
      const value = resolveConfigOptionValue(
        genericModelSelector,
        botConfigOptionValues[genericModelSelector.configId]
      );
      if (typeof value === 'string' && value.trim()) return value;
    }
    return resolved.selectedModelId ?? normalizeBotRunConfig(effectiveBotRunConfig)?.modelId ?? null;
  }, [
    botConfigOptionValues,
    effectiveBotRunConfig,
    genericModelSelector,
    modelOptions.length,
    resolved.selectedModelId,
  ]);

  const { modelLabel, thinkingLabel, speedLabel, summaryLabel } = useMemo(() => {
    const ordered = orderAcpConfigOptionSelectors(botConfigOptionSelectors);
    const modelPickerOptions =
      modelOptions.length > 0 ? modelOptions : (ordered.modelSelectors[0]?.options ?? []);
    const resolvedModelLabel =
      (effectiveSelectedModelId
        ? modelPickerOptions.find((opt) => opt.value === effectiveSelectedModelId)?.label
        : null) ?? effectiveSelectedModelId;

    const thinkingSelector = ordered.thoughtLevelSelectors.find(
      (selector): selector is AcpSelectConfigOptionSelector => selector.type === 'select'
    );
    const thinkingValue = thinkingSelector
      ? (resolveConfigOptionValue(
          thinkingSelector,
          botConfigOptionValues[thinkingSelector.configId]
        ) as string | null)
      : null;
    const resolvedThinkingLabel =
      thinkingSelector?.options.find((opt) => opt.value === thinkingValue)?.label ?? thinkingValue;

    const speedTierSelector = ordered.speedTierSelectors[0];
    const speedTierValue = speedTierSelector
      ? (resolveConfigOptionValue(
          speedTierSelector,
          botConfigOptionValues[speedTierSelector.configId]
        ) as string | null)
      : null;
    const fastSelector = ordered.fastModeSelectors[0];
    const fastOn = fastSelector
      ? resolveOnOffConfigOptionEnabled(fastSelector, botConfigOptionValues[fastSelector.configId])
      : false;
    const resolvedSpeedLabel = fastOn
      ? 'Fast'
      : speedTierValue && speedTierValue !== 'off'
        ? (speedTierSelector?.options.find((opt) => opt.value === speedTierValue)?.label ??
          speedTierValue)
        : null;

    return {
      modelLabel: resolvedModelLabel,
      thinkingLabel: resolvedThinkingLabel,
      speedLabel: resolvedSpeedLabel,
      summaryLabel: formatBotRunConfigSummary({
        modelLabel: resolvedModelLabel,
        thinkingLabel: resolvedThinkingLabel,
        speedLabel: resolvedSpeedLabel,
      }),
    };
  }, [botConfigOptionSelectors, botConfigOptionValues, effectiveSelectedModelId, modelOptions]);

  // Serialize rapid back-to-back Bot runConfig updates (e.g. picking Model then
  // immediately picking Thinking) so the second write builds on the first.
  const latestStateRef = useRef({
    bot,
    canManage,
    effectiveBotRunConfig,
    effectiveSelectedModelId,
    genericModelConfigId,
  });
  latestStateRef.current = {
    bot,
    canManage,
    effectiveBotRunConfig,
    effectiveSelectedModelId,
    genericModelConfigId,
  };
  const writeChainRef = useRef<Promise<void>>(Promise.resolve());
  const queuedDraftRef = useRef<{
    botId: BotId;
    revision: number;
    runConfig: BotRunConfig | undefined;
  } | null>(null);

  const commitRunConfigUpdate = useCallback(
    (update: BotRunConfigUpdate) => {
      const current = latestStateRef.current;
      if (!current.bot || !current.canManage) return;
      const targetBot = current.bot;
      const baseRunConfig =
        queuedDraftRef.current && queuedDraftRef.current.botId === targetBot.id
          ? queuedDraftRef.current.runConfig
          : current.effectiveBotRunConfig;
      const nextRunConfig = updateBotRunConfig(baseRunConfig, update);
      const nextRevision =
        Math.max(
          targetBot.revision,
          queuedDraftRef.current?.botId === targetBot.id ? queuedDraftRef.current.revision : 0
        ) + 1;
      queuedDraftRef.current = {
        botId: targetBot.id,
        revision: nextRevision,
        runConfig: nextRunConfig,
      };
      setPendingOverride({
        botId: targetBot.id,
        targetRevision: nextRevision,
        runConfig: nextRunConfig,
      });

      const snapshotBot: WorkspaceBot = {
        ...targetBot,
        ...(nextRunConfig ? { runConfig: nextRunConfig } : {}),
        updatedAt: Date.now(),
        revision: nextRevision,
      };
      if (!nextRunConfig) {
        delete (snapshotBot as { runConfig?: BotRunConfig }).runConfig;
      }

      writeChainRef.current = writeChainRef.current
        .catch(() => undefined)
        .then(async () => {
          await upsertBot(snapshotBot);
        })
        .catch((error: unknown) => {
          if (queuedDraftRef.current?.botId === targetBot.id) {
            queuedDraftRef.current = null;
          }
          setPendingOverride((prev) => (prev?.botId === targetBot.id ? null : prev));
          toast.error(error instanceof Error ? error.message : String(error));
        })
        .finally(() => {
          if (
            queuedDraftRef.current?.botId === targetBot.id &&
            queuedDraftRef.current.revision === nextRevision
          ) {
            queuedDraftRef.current = null;
          }
        });
    },
    [upsertBot]
  );

  const selectModel = useCallback(
    (modelId: string) => {
      commitRunConfigUpdate({ type: 'model', modelId });
    },
    [commitRunConfigUpdate]
  );

  const selectConfigOption = useCallback(
    (configId: string, value: AcpConfigOptionValue) => {
      const current = latestStateRef.current;
      const isModelOption =
        configId === 'model' ||
        (current.genericModelConfigId != null && configId === current.genericModelConfigId);
      if (isModelOption && typeof value === 'string') {
        commitRunConfigUpdate({ type: 'model', modelId: value });
        return;
      }
      if (!isBotRunConfigOptionKey(configId)) return;
      commitRunConfigUpdate({
        type: 'configOption',
        configId,
        value,
        resolvedModelId: current.effectiveSelectedModelId,
      });
    },
    [commitRunConfigUpdate]
  );

  const composerAgent = useMemo<ComposerAgentState>(
    () => ({
      target: {
        agentConfigId: effectiveAgentConfigId,
        agentConfig: committedAgentConfig,
        cliType: effectiveCliType,
        agentType: effectiveAgentType,
      },
      mode: { kind: 'locked' },
    }),
    [committedAgentConfig, effectiveAgentConfigId, effectiveAgentType, effectiveCliType]
  );

  const prepareTurnSendRef = useRef({
    effectiveAgentConfigId,
    effectiveCliType,
    effectiveAgentType,
    sessionMachine,
    acpSessionId: session?.acpSessionId,
  });
  prepareTurnSendRef.current = {
    effectiveAgentConfigId,
    effectiveCliType,
    effectiveAgentType,
    sessionMachine,
    acpSessionId: session?.acpSessionId,
  };

  const prepareTurnSend = useCallback((): TurnSendAgentPlan => {
    const current = prepareTurnSendRef.current;
    const includeAgentConfigId =
      machineSupportsSessionAgentSwitch(current.sessionMachine) &&
      Boolean(current.effectiveAgentConfigId);
    return {
      kind: 'composer-turn',
      fields: {
        ...(includeAgentConfigId && current.effectiveAgentConfigId
          ? { agentConfigId: current.effectiveAgentConfigId }
          : {}),
        cliType: current.effectiveCliType,
        agentType: current.effectiveAgentType,
        ...(current.acpSessionId ? { resume: current.acpSessionId } : {}),
      },
      switchesCommittedAgent: false,
      onAccepted: () => {},
    };
  }, []);

  const steerCapability = effectiveAgentConfigId
    ? sessionMachine?.acpCapabilities?.[getAcpCapabilityCacheKey(effectiveAgentConfigId)]
    : undefined;
  const steerAllowed =
    allowNativeSteer ||
    encryptedRemoteSteerAvailable({
      contentMode: runtime?.contentMode,
      protectedRpcAvailable: runtime?.protectedRpcAvailable,
      machine: sessionMachine,
    });
  const nativeSteerSupport = steerAllowed
    ? resolveNativeSteerSupport(capabilityAuthority, steerCapability)
    : 'unknown';

  return {
    availableCommands,
    committedAgentConfig,
    composerAgent,
    configOptionSelectors: botConfigOptionSelectors,
    configOptionValues: botConfigOptionValues,
    modelLabel,
    modelOptions,
    nativeSteerSupport,
    prepareTurnSend,
    selectConfigOption,
    selectedModelId: effectiveSelectedModelId,
    selectModel,
    sessionMachine,
    speedLabel,
    summaryLabel,
    thinkingLabel,
    usesProviderDefault: normalizeBotRunConfig(effectiveBotRunConfig) === undefined,
  };
}
