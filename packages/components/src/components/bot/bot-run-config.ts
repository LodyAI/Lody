import {
  areBotRunConfigsEqual,
  isBotRunConfigOptionKey,
  isSupportedBotAgentConfig,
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
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getAgentConfigsByMachineAtomFamily } from '@/atoms/agents';
import type { WorkspaceRuntime } from '@/atoms/runtime';
import {
  resolveConfigOptionValue,
  type AcpConfigOptionSelector,
  type AcpConfigOptionValue,
} from '@/components/shared/acp-selector-options';
import { useResolvedAcpSessionConfigSelection } from '@/hooks/use-acp-session-config-selection';
import { useLatestRef } from '@/hooks/use-latest-ref';
import { useSessionAcpSelectorContext } from '@/hooks/use-session-acp-selector-context';
import { resolveSessionNativeSteerSupport } from '@/hooks/use-session-run-config';
import { useWorkspaceBotActions } from '@/hooks/use-workspace-bots-catalog';
import {
  buildAcpSessionConfigCandidates,
  EMPTY_ACP_SESSION_USER_CONFIG_EDITS,
  findGenericModelSelector,
  isPerModelSelector,
  overlayFlatAcpSessionConfigPreferences,
  type AcpSessionConfigPreferences,
} from '@/lib/acp-session-config-selection';
import { describeRunConfigSelection } from '@/lib/recent-run-configs';
import {
  resolveTurnInputAgentSwitchFields,
  type ComposerAgentState,
  type TurnSendAgentPlan,
} from '@/lib/session-agent-switch';
import { toast } from '@/lib/toast';

/**
 * Whether an already-bound `WorkspaceBot.agentConfigId` target is allowed on
 * Bot chat/reset flows. Production strictly requires Lody Agent (`builtin:sorbet`);
 * unpackaged desktop E2E (`window.__LODY_E2E__ === true`) preserves scripted
 * `custom-e2e-*` agents seeded by `seedBot`.
 */
export const isBotBoundAgentConfigAllowed = (
  config: Partial<Pick<AgentConfigMeta, 'cliType' | 'agentType'>> | null | undefined
): boolean =>
  isSupportedBotAgentConfig(config, {
    allowE2eScripted: typeof window !== 'undefined' && window.__LODY_E2E__ === true,
  });

/**
 * Resolves the authoritative Bot agent configuration on `machineId`.
 *
 * When `agentConfigId` exists in `configs` on that machine but is no longer
 * supported (e.g. a retired Pi config), it is explicitly dropped instead of
 * carried forward via `fallbackAgentConfigId`.
 */
export function resolveBotAgentConfig(
  configs: readonly AgentConfigMeta[],
  target: {
    readonly machineId?: MachineId | null;
    readonly agentConfigId?: AgentConfigId | null;
  }
): {
  readonly agentConfig: AgentConfigMeta | undefined;
  readonly fallbackAgentConfigId: AgentConfigId | undefined;
} {
  const onMachine = target.machineId
    ? configs.filter((cfg) => cfg.machineId === target.machineId)
    : configs;
  let rejectedBoundId = false;
  if (target.agentConfigId) {
    const exact = onMachine.find((cfg) => cfg.id === target.agentConfigId);
    if (exact) {
      if (isBotBoundAgentConfigAllowed(exact)) {
        return { agentConfig: exact, fallbackAgentConfigId: exact.id };
      }
      rejectedBoundId = true;
    }
  }
  const fallbackSorbet = onMachine.find((cfg) => isSupportedBotAgentConfig(cfg));
  if (fallbackSorbet) {
    return { agentConfig: fallbackSorbet, fallbackAgentConfigId: fallbackSorbet.id };
  }
  return {
    agentConfig: undefined,
    fallbackAgentConfigId: rejectedBoundId ? undefined : (target.agentConfigId ?? undefined),
  };
}

/**
 * Restricts ACP config option selectors exposed in Bot surfaces to model plus
 * persistable model-scoped thinking/speed controls, omitting permission modes,
 * plan toggles, and any option key that `updateBotRunConfig` would reject.
 */
export function filterBotConfigOptionSelectors(
  selectors: readonly AcpConfigOptionSelector[]
): AcpConfigOptionSelector[] {
  return selectors.filter(
    (selector) =>
      (selector.category === 'model' && selector.type === 'select') ||
      (isPerModelSelector(selector) && isBotRunConfigOptionKey(selector.configId))
  );
}

/** Keeps only Bot-allowed model/thinking/speed keys (plus an optional generic model key). */
export function pickBotConfigOptionValues(
  values: Readonly<Record<string, AcpConfigOptionValue | undefined>> | undefined,
  genericModelConfigId?: string | null
): Record<string, AcpConfigOptionValue> {
  if (!values) return {};
  const filtered: Record<string, AcpConfigOptionValue> = {};
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) continue;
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

  const providerConfigValues = pickBotConfigOptionValues(
    resolveSessionDefaultConfigOptionValues(providerSessionDefaults, effectiveModelId)
  );
  if (providerModelId) {
    providerConfigValues.model = providerModelId;
  }

  let providerModelConfigOptions: Record<string, Record<string, AcpConfigOptionValue>> | undefined;
  if (providerSessionDefaults?.modelConfigOptionValues) {
    const filteredModels: Record<string, Record<string, AcpConfigOptionValue>> = {};
    for (const [modelId, entries] of Object.entries(
      providerSessionDefaults.modelConfigOptionValues
    )) {
      const modelEntries = pickBotConfigOptionValues(entries);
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
  if (!botRunConfig) return basePreferences;

  const overlayConfigValues = pickBotConfigOptionValues(
    botRunConfig.modelId
      ? { ...botRunConfig.configOptionValues, model: botRunConfig.modelId }
      : botRunConfig.configOptionValues,
    'model'
  );
  return overlayFlatAcpSessionConfigPreferences(basePreferences, {
    ...(botRunConfig.modelId ? { modelId: botRunConfig.modelId } : {}),
    ...(Object.keys(overlayConfigValues).length > 0
      ? { configOptionValues: overlayConfigValues }
      : {}),
  });
}

export type PendingBotRunConfigOverride = {
  readonly botId: BotId;
  readonly targetRevision: number;
  readonly runConfig: BotRunConfig | undefined;
};

/**
 * Single-flight coalescing writer for `WorkspaceBot.runConfig` mutations.
 *
 * - Suppresses no-op selections without touching Workspace Flock.
 * - Coalesces rapid Model + Thinking edits while a write is in flight.
 * - Reads the freshest `WorkspaceBot` right before each write so concurrent
 *   profile edits (name, memory, visibility) are never overwritten.
 * - On failure, rolls back optimistic state and halts unless a newer user edit
 *   has already superseded the failed attempt (preventing revision inversion).
 */
export function createBotRunConfigWriter(deps: {
  readonly getLatestBot: () => WorkspaceBot | null | undefined;
  readonly canManage: () => boolean;
  readonly upsertBot: (next: WorkspaceBot) => Promise<void>;
  readonly now?: () => number;
  readonly onOptimisticChange: (override: PendingBotRunConfigOverride | null) => void;
  readonly onError: (error: unknown) => void;
}) {
  let disposed = false;
  let inFlight = false;
  let activeBotId: BotId | null = null;
  let desired: BotRunConfig | undefined;
  let dirty = false;
  let mutationSeq = 0;
  let lastWrittenRevision = 0;

  const flush = async (): Promise<void> => {
    if (inFlight) return;
    inFlight = true;
    try {
      while (!disposed && dirty) {
        const targetBotId = activeBotId;
        const latestBot = deps.getLatestBot();
        if (!latestBot || latestBot.id !== targetBotId || !deps.canManage()) {
          dirty = false;
          if (!disposed) deps.onOptimisticChange(null);
          return;
        }
        const runConfigToWrite = desired;
        const attemptSeq = mutationSeq;
        const nextRevision = Math.max(latestBot.revision, lastWrittenRevision) + 1;
        dirty = false;

        if (!disposed) {
          deps.onOptimisticChange({
            botId: latestBot.id,
            targetRevision: nextRevision,
            runConfig: runConfigToWrite,
          });
        }

        const snapshotBot: WorkspaceBot = {
          ...latestBot,
          ...(runConfigToWrite ? { runConfig: runConfigToWrite } : {}),
          updatedAt: (deps.now ?? Date.now)(),
          revision: nextRevision,
        };
        if (!runConfigToWrite) {
          delete (snapshotBot as { runConfig?: BotRunConfig }).runConfig;
        }

        try {
          await deps.upsertBot(snapshotBot);
          if (activeBotId === latestBot.id) {
            lastWrittenRevision = Math.max(lastWrittenRevision, nextRevision);
          }
        } catch (error: unknown) {
          if (disposed) return;
          // If a newer edit arrived while this write failed, loop to flush the
          // newer intent; otherwise roll back optimistic UI cleanly and report.
          if (mutationSeq === attemptSeq && activeBotId === latestBot.id) {
            dirty = false;
            deps.onOptimisticChange(null);
            deps.onError(error);
            return;
          }
          deps.onError(error);
        }
      }
    } finally {
      inFlight = false;
      if (!disposed && dirty) {
        void flush();
      }
    }
  };

  return {
    apply(update: BotRunConfigUpdate): void {
      if (disposed || !deps.canManage()) return;
      const latestBot = deps.getLatestBot();
      if (!latestBot) return;
      if (activeBotId !== latestBot.id) {
        activeBotId = latestBot.id;
        desired = normalizeBotRunConfig(latestBot.runConfig);
        dirty = false;
        lastWrittenRevision = latestBot.revision;
      }
      const baseRunConfig =
        inFlight || dirty ? desired : normalizeBotRunConfig(latestBot.runConfig);
      const nextRunConfig = updateBotRunConfig(baseRunConfig, update);
      if (areBotRunConfigsEqual(baseRunConfig, nextRunConfig)) {
        return;
      }
      desired = nextRunConfig;
      dirty = true;
      mutationSeq += 1;
      const previewRevision = Math.max(latestBot.revision, lastWrittenRevision) + 1;
      deps.onOptimisticChange({
        botId: latestBot.id,
        targetRevision: previewRevision,
        runConfig: nextRunConfig,
      });
      void flush();
    },
    dispose(): void {
      disposed = true;
      dirty = false;
    },
  };
}

function useResolvedBotRunConfig({
  bot,
  machineId,
  agentConfigId,
  session,
  effectiveBotRunConfig,
  sessionCommands,
  enabled = true,
}: {
  readonly bot: WorkspaceBot | null | undefined;
  readonly machineId: MachineId | null | undefined;
  readonly agentConfigId?: AgentConfigId | null;
  readonly session?: Pick<
    SessionMeta,
    'id' | 'machineId' | 'agentConfigId' | 'cliType' | 'agentType' | 'acpSessionId'
  > | null;
  readonly effectiveBotRunConfig: BotRunConfig | undefined;
  readonly sessionCommands?: AcpCommandSummary[];
  readonly enabled?: boolean;
}) {
  const effectiveMachineId = enabled
    ? (bot?.machineId ?? machineId ?? session?.machineId ?? null)
    : null;
  const machineAgentConfigs = useAtomValue(
    getAgentConfigsByMachineAtomFamily(effectiveMachineId ?? undefined)
  );
  const preferredAgentConfigId = bot?.agentConfigId ?? agentConfigId ?? session?.agentConfigId;
  const { agentConfig: committedAgentConfig, fallbackAgentConfigId } = useMemo(
    () =>
      resolveBotAgentConfig(machineAgentConfigs, {
        machineId: effectiveMachineId,
        agentConfigId: preferredAgentConfigId,
      }),
    [effectiveMachineId, machineAgentConfigs, preferredAgentConfigId]
  );

  const effectiveAgentConfigId = committedAgentConfig?.id ?? fallbackAgentConfigId;
  const effectiveCliType = committedAgentConfig?.cliType ?? session?.cliType ?? 'builtin';
  const effectiveAgentType = committedAgentConfig?.agentType ?? session?.agentType ?? 'sorbet';

  const preferences = useMemo(
    () =>
      enabled
        ? buildBotRunConfigPreferences(committedAgentConfig?.sessionDefaults, effectiveBotRunConfig)
        : {},
    [committedAgentConfig?.sessionDefaults, effectiveBotRunConfig, enabled]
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

  const { availableCommands, capabilityAuthority, modelOptions, selectorOptions, sessionMachine } =
    useSessionAcpSelectorContext({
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

  const configOptionSelectors = useMemo(
    () => filterBotConfigOptionSelectors(resolved.configOptionSelectors),
    [resolved.configOptionSelectors]
  );
  const genericModelSelector = useMemo(
    () => findGenericModelSelector(modelOptions, configOptionSelectors),
    [configOptionSelectors, modelOptions]
  );
  const genericModelConfigId = genericModelSelector?.configId ?? null;
  const configOptionValues = useMemo(
    () => pickBotConfigOptionValues(resolved.configOptionValues, genericModelConfigId),
    [genericModelConfigId, resolved.configOptionValues]
  );

  const selectedModelId = useMemo(() => {
    if (modelOptions.length > 0) return resolved.selectedModelId;
    if (genericModelSelector) {
      const value = resolveConfigOptionValue(
        genericModelSelector,
        configOptionValues[genericModelSelector.configId]
      );
      if (typeof value === 'string' && value.trim()) return value;
    }
    return (
      resolved.selectedModelId ?? normalizeBotRunConfig(effectiveBotRunConfig)?.modelId ?? null
    );
  }, [
    configOptionValues,
    effectiveBotRunConfig,
    genericModelSelector,
    modelOptions.length,
    resolved.selectedModelId,
  ]);

  return {
    availableCommands,
    capabilityAuthority,
    committedAgentConfig,
    configOptionSelectors,
    configOptionValues,
    effectiveAgentConfigId,
    effectiveAgentType,
    effectiveCliType,
    genericModelConfigId,
    modelOptions,
    selectedModelId,
    sessionMachine,
  };
}

/**
 * Read-only Bot model/thinking summary hook for Settings, Connectors, and
 * Specialist edit surfaces. Carries no write state, refs, or composer actions.
 */
export function useBotRunConfigSummary({
  bot,
  machineId,
  agentConfigId,
  enabled = true,
}: {
  readonly bot: WorkspaceBot | null | undefined;
  readonly machineId: MachineId | null | undefined;
  readonly agentConfigId?: AgentConfigId | null;
  readonly enabled?: boolean;
}) {
  const { t } = useTranslation();
  const {
    committedAgentConfig,
    configOptionSelectors,
    configOptionValues,
    modelOptions,
    selectedModelId,
  } = useResolvedBotRunConfig({
    bot,
    machineId,
    agentConfigId,
    effectiveBotRunConfig: bot?.runConfig,
    enabled,
  });

  const summaryLabel = useMemo(() => {
    if (!enabled) return null;
    const face = describeRunConfigSelection({
      modelOptions,
      selectedModelId,
      configOptionSelectors,
      configOptionValues,
    });
    const speedLabel =
      face.speedTierLabel ?? (face.fastOn ? t('chat.runConfig.fastLabel', 'Fast') : null);
    const parts = [face.modelLabel, face.reasoningLabel, speedLabel]
      .map((part) => part?.trim())
      .filter((part): part is string => Boolean(part));
    return parts.length > 0 ? parts.join(' · ') : null;
  }, [configOptionSelectors, configOptionValues, enabled, modelOptions, selectedModelId, t]);

  return {
    committedAgentConfig,
    summaryLabel,
  };
}

export interface UseBotRunConfigOptions {
  readonly bot: WorkspaceBot | null | undefined;
  readonly machineId: MachineId | null | undefined;
  readonly agentConfigId?: AgentConfigId | null;
  readonly session: Pick<
    SessionMeta,
    'id' | 'machineId' | 'agentConfigId' | 'cliType' | 'agentType' | 'acpSessionId'
  >;
  readonly runtime?: Pick<WorkspaceRuntime, 'contentMode' | 'protectedRpcAvailable'> | null;
  readonly canManage?: boolean;
  readonly sessionCommands?: AcpCommandSummary[];
  readonly allowNativeSteer?: boolean;
}

/**
 * Interactive Bot composer hook: resolves the locked Lody Agent target, filtered
 * model/thinking/speed controls, native steer support, turn-send plan, and
 * single-flight Workspace Flock persistence for quick switches.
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
  const [pendingOverride, setPendingOverride] = useState<PendingBotRunConfigOverride | null>(null);
  const activePending =
    pendingOverride &&
    bot &&
    pendingOverride.botId === bot.id &&
    bot.revision < pendingOverride.targetRevision
      ? pendingOverride
      : null;
  const effectiveBotRunConfig = activePending ? activePending.runConfig : bot?.runConfig;

  const {
    availableCommands,
    capabilityAuthority,
    committedAgentConfig,
    configOptionSelectors,
    configOptionValues,
    effectiveAgentConfigId,
    effectiveAgentType,
    effectiveCliType,
    genericModelConfigId,
    modelOptions,
    selectedModelId,
    sessionMachine,
  } = useResolvedBotRunConfig({
    bot,
    machineId,
    agentConfigId,
    session,
    effectiveBotRunConfig,
    sessionCommands,
  });

  const latestRef = useLatestRef({
    bot,
    canManage,
    upsertBot,
    selectedModelId,
    genericModelConfigId,
    session,
    effectiveAgentConfigId,
    effectiveCliType,
    effectiveAgentType,
    sessionMachine,
  });

  const writerRef = useRef<ReturnType<typeof createBotRunConfigWriter> | null>(null);
  useEffect(() => {
    const writer = createBotRunConfigWriter({
      getLatestBot: () => latestRef.current.bot,
      canManage: () => latestRef.current.canManage,
      upsertBot: (next) => latestRef.current.upsertBot(next),
      onOptimisticChange: setPendingOverride,
      onError: (error) => {
        toast.error(error instanceof Error ? error.message : String(error));
      },
    });
    writerRef.current = writer;
    return () => {
      writer.dispose();
      if (writerRef.current === writer) {
        writerRef.current = null;
      }
    };
  }, [latestRef]);

  const selectModel = useCallback((modelId: string) => {
    writerRef.current?.apply({ type: 'model', modelId });
  }, []);

  const selectConfigOption = useCallback(
    (configId: string, value: AcpConfigOptionValue) => {
      const current = latestRef.current;
      const isModelOption =
        configId === 'model' ||
        (current.genericModelConfigId != null && configId === current.genericModelConfigId);
      if (isModelOption && typeof value === 'string') {
        writerRef.current?.apply({ type: 'model', modelId: value });
        return;
      }
      if (!isBotRunConfigOptionKey(configId)) return;
      writerRef.current?.apply({
        type: 'configOption',
        configId,
        value,
        resolvedModelId: current.selectedModelId,
      });
    },
    [latestRef]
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

  const prepareTurnSend = useCallback((): TurnSendAgentPlan => {
    const current = latestRef.current;
    const { fields, switchesCommittedAgent } = resolveTurnInputAgentSwitchFields({
      session: current.session,
      isSwitchingAgent: false,
      effectiveAgentConfigId: current.effectiveAgentConfigId,
      effectiveCliType: current.effectiveCliType,
      effectiveAgentType: current.effectiveAgentType,
      machine: current.sessionMachine,
    });
    return {
      kind: 'composer-turn',
      fields,
      switchesCommittedAgent,
      onAccepted: () => {},
    };
  }, [latestRef]);

  const nativeSteerSupport = resolveSessionNativeSteerSupport({
    agentConfigId: effectiveAgentConfigId,
    sessionMachine,
    capabilityAuthority,
    runtime,
    allowNativeSteer,
  });

  return {
    availableCommands,
    committedAgentConfig,
    composerAgent,
    configOptionSelectors,
    configOptionValues,
    modelOptions,
    nativeSteerSupport,
    prepareTurnSend,
    selectConfigOption,
    selectedModelId,
    selectModel,
    sessionMachine,
  };
}
