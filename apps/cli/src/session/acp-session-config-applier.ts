import {
  ACP_CONFIG_OPTION_OFF_VALUE,
  ACP_CONFIG_OPTION_ON_VALUE,
  ACP_FAST_MODE_VALUE_FAST,
  ACP_PLAN_PERMISSION_MODE_ID,
  ACP_REASONING_EFFORT_CONFIG_ID,
  ACP_THOUGHT_LEVEL_CATEGORY,
  isAcpFastModeConfigId,
  isAcpNormalSpeedAlias,
  isAcpPlanModeConfigOption,
  isAcpThoughtLevelConfigOption,
  isPerModelControlConfigId,
  isSensitiveAcpConfigOptionId,
  type ACPSessionId,
  type AcpConfigOptionValue,
  type AgentConfigCliType,
  type SessionId,
  type SessionAcpRuntimeConfigPatch,
} from '@lody/shared';
import type { AgentClient } from '@/agent/agent-client';
import { getAcpRuntimeConfigPatchFromOptions } from '@/lib/acp/runtime-config';
import type { Logger } from '@/utils/logger';

const MAX_ACP_CONFIG_VALUE_LOG_LENGTH = 160;

function formatAcpConfigValueForLog(configId: string, value: AcpConfigOptionValue): string {
  if (isSensitiveAcpConfigOptionId(configId)) {
    return '<redacted>';
  }
  if (typeof value === 'string') {
    const normalized = value.replace(/\s+/g, ' ').trim();
    const truncated =
      normalized.length > MAX_ACP_CONFIG_VALUE_LOG_LENGTH
        ? `${normalized.slice(0, MAX_ACP_CONFIG_VALUE_LOG_LENGTH)}...`
        : normalized;
    return JSON.stringify(truncated);
  }
  return String(value);
}

function shouldSkipFableFastModeDisable(args: {
  modelId: string | undefined;
  configId: string;
  value: AcpConfigOptionValue;
}): boolean {
  return (
    args.modelId?.toLowerCase().includes('fable') === true &&
    isAcpFastModeConfigId(args.configId) &&
    (args.value === false || isAcpNormalSpeedAlias(args.value))
  );
}

type LiveConfigOption = {
  id: string;
  category?: string | null;
  type?: string;
  currentValue?: unknown;
  options?: ReadonlyArray<{ value?: string; options?: ReadonlyArray<{ value?: string }> }>;
};

function collectLiveSelectOptionValues(option: LiveConfigOption): Set<string> {
  const values = new Set<string>();
  for (const entry of option.options ?? []) {
    if (typeof entry.value === 'string') {
      values.add(entry.value);
    } else if (Array.isArray(entry.options)) {
      for (const child of entry.options) {
        if (typeof child.value === 'string') {
          values.add(child.value);
        }
      }
    }
  }
  return values;
}

/**
 * Reconciles a fast-mode / speed-tier value against the live target model's
 * advertised config option so legacy boolean settings work on multi-tier speed
 * selects and unsupported tiers are never submitted to a model that lacks them.
 */
function resolveLiveFastModeValue(
  configId: string,
  value: AcpConfigOptionValue,
  liveOptions: readonly LiveConfigOption[]
): { skip: true } | { skip: false; value: AcpConfigOptionValue } {
  if (!isAcpFastModeConfigId(configId) || liveOptions.length === 0) {
    return { skip: false, value };
  }
  const liveOption = liveOptions.find((candidate) => candidate.id === configId);
  if (!liveOption) {
    return { skip: true };
  }
  if (liveOption.type === 'boolean') {
    if (typeof value === 'boolean') return { skip: false, value };
    if (value === ACP_CONFIG_OPTION_ON_VALUE || value === ACP_FAST_MODE_VALUE_FAST) {
      return { skip: false, value: true };
    }
    if (isAcpNormalSpeedAlias(value)) {
      return { skip: false, value: false };
    }
    return { skip: true };
  }
  if (liveOption.type === 'select') {
    const allowed = collectLiveSelectOptionValues(liveOption);
    if (typeof value === 'string') {
      if (allowed.has(value)) return { skip: false, value };
      if (isAcpNormalSpeedAlias(value) && allowed.has(ACP_CONFIG_OPTION_OFF_VALUE)) {
        return { skip: false, value: ACP_CONFIG_OPTION_OFF_VALUE };
      }
      if (value === ACP_CONFIG_OPTION_ON_VALUE && allowed.has(ACP_FAST_MODE_VALUE_FAST)) {
        return { skip: false, value: ACP_FAST_MODE_VALUE_FAST };
      }
      if (value === ACP_FAST_MODE_VALUE_FAST && allowed.has(ACP_CONFIG_OPTION_ON_VALUE)) {
        return { skip: false, value: ACP_CONFIG_OPTION_ON_VALUE };
      }
      return { skip: true };
    }
    if (value === true) {
      if (allowed.has(ACP_FAST_MODE_VALUE_FAST)) {
        return { skip: false, value: ACP_FAST_MODE_VALUE_FAST };
      }
      if (allowed.has(ACP_CONFIG_OPTION_ON_VALUE)) {
        return { skip: false, value: ACP_CONFIG_OPTION_ON_VALUE };
      }
      return { skip: true };
    }
    if (allowed.has(ACP_CONFIG_OPTION_OFF_VALUE)) {
      return { skip: false, value: ACP_CONFIG_OPTION_OFF_VALUE };
    }
    return { skip: true };
  }
  return { skip: false, value };
}

export type AcpSessionConfigTarget = {
  sessionId: SessionId;
  acpSessionId: ACPSessionId | null;
  agentClient: AgentClient | null;
};

export type AcpSessionRunConfig = {
  cliType?: AgentConfigCliType;
  agentType?: string;
  modeId?: string;
  modelId?: string;
  configOptionValues?: Record<string, AcpConfigOptionValue>;
};

export type AcpSessionRunConfigApplyResult = {
  /** Every selection rejected by the agent, retained for diagnostics. */
  rejectedSelections: string[];
  /** Rejections that should become a user-visible Agent warning. */
  warningSelections: string[];
  /** Agent-confirmed state after applying the requested selections. */
  runtimeConfigPatch: SessionAcpRuntimeConfigPatch | null;
};

function isCodexOrClaudeRunConfig(config: AcpSessionRunConfig): boolean {
  return (
    config.agentType === 'codex' || config.agentType === 'claude' || config.agentType === 'sorbet'
  );
}

function isKnownRunConfigOption(
  configId: string,
  agentConfigOptions: ReadonlyArray<{ id: string; category?: string | null }>
): boolean {
  if (
    configId === ACP_REASONING_EFFORT_CONFIG_ID ||
    configId === ACP_THOUGHT_LEVEL_CATEGORY ||
    isPerModelControlConfigId(configId) ||
    isAcpFastModeConfigId(configId) ||
    isAcpPlanModeConfigOption({ id: configId }) ||
    isAcpThoughtLevelConfigOption({ id: configId })
  ) {
    return true;
  }
  const option = agentConfigOptions.find((candidate) => candidate.id === configId);
  return option
    ? isAcpThoughtLevelConfigOption({ id: option.id, category: option.category ?? undefined })
    : false;
}

export async function applyAcpSessionRunConfig(args: {
  session: AcpSessionConfigTarget;
  config: AcpSessionRunConfig;
  logger: Logger;
  signal?: AbortSignal;
}): Promise<AcpSessionRunConfigApplyResult> {
  const { session, config, logger, signal } = args;
  const assertNotAborted = (): void => {
    if (!signal?.aborted) return;
    throw signal.reason instanceof Error
      ? signal.reason
      : new Error('ACP run configuration was aborted');
  };
  const { sessionId, acpSessionId, agentClient } = session;
  const configOptionValues = config.configOptionValues;
  const configOptionEntries = configOptionValues ? Object.entries(configOptionValues) : [];
  const configOptionSummary =
    configOptionEntries.length > 0
      ? configOptionEntries
          .map(([configId, value]) => `${configId}=${formatAcpConfigValueForLog(configId, value)}`)
          .join(',')
      : 'none';
  logger.debug(
    `[${sessionId}] applyAcpSessionRunConfig called (cliType=${config.cliType ?? 'unknown'} agentType=${
      config.agentType ?? 'unknown'
    } modeId=${config.modeId ?? 'none'} modelId=${
      config.modelId ?? 'none'
    } configOptions=${configOptionEntries.length} configOptionValues=${configOptionSummary})`
  );
  if (!agentClient?.isCreated() || !acpSessionId) {
    logger.debug(`[${sessionId}] applyAcpSessionRunConfig skipped (agentClient not ready)`);
    return { rejectedSelections: [], warningSelections: [], runtimeConfigPatch: null };
  }

  const rejectedSelections: string[] = [];
  const warningSelections: string[] = [];
  let confirmedLegacyModeId: string | undefined;
  let confirmedLegacyModelId: string | undefined;
  const agentConfigOptions = agentClient.getConfigOptions?.() ?? [];
  const suppressKnownRunConfigWarnings = isCodexOrClaudeRunConfig(config);
  const recordRejection = (selection: string, suppressWarning: boolean): void => {
    rejectedSelections.push(selection);
    if (!suppressWarning) {
      warningSelections.push(selection);
    }
  };
  const modeConfigId =
    agentConfigOptions.find((option) => option.category === 'mode')?.id ?? 'mode';
  const modelConfigId =
    agentConfigOptions.find((option) => option.category === 'model')?.id ?? 'model';
  const configOptionModeId = configOptionValues?.[modeConfigId];
  const targetModeId =
    config.modeId ?? (typeof configOptionModeId === 'string' ? configOptionModeId : undefined);
  const configOptionModelId = configOptionValues?.[modelConfigId];
  const targetModelId =
    config.modelId ?? (typeof configOptionModelId === 'string' ? configOptionModelId : undefined);

  const liveModeOption = (agentConfigOptions as readonly LiveConfigOption[]).find(
    (option) => option.id === modeConfigId
  );
  const liveModelOption = (agentConfigOptions as readonly LiveConfigOption[]).find(
    (option) => option.id === modelConfigId
  );
  const hadPendingConfigUpdates = agentClient.hasPendingConfigUpdates?.() === true;
  const hasPendingConfigUpdates = (): boolean =>
    hadPendingConfigUpdates || agentClient.hasPendingConfigUpdates?.() === true;
  let modeChanged = false;
  let modelChanged = false;

  // Modes can change the model, and models can reset model-dependent options.
  // Resolve both representations before applying effort, regardless of key order.
  // Skip redundant JSON-RPC round-trips when `session/new` already reports the
  // exact live value and no inbound config notification is pending.
  if (targetModeId) {
    assertNotAborted();
    if (!hasPendingConfigUpdates() && liveModeOption?.currentValue === targetModeId) {
      confirmedLegacyModeId = targetModeId;
    } else {
      try {
        await agentClient.setSessionMode?.(acpSessionId, targetModeId);
        confirmedLegacyModeId = targetModeId;
        modeChanged = true;
      } catch (error) {
        assertNotAborted();
        recordRejection(
          `mode=${JSON.stringify(targetModeId)}`,
          suppressKnownRunConfigWarnings && targetModeId === ACP_PLAN_PERMISSION_MODE_ID
        );
        logger.debug(
          `[${sessionId}] Failed to set ACP mode ${JSON.stringify(targetModeId)}: ${String(error)}`
        );
      }
      assertNotAborted();
    }
  }
  if (targetModelId) {
    assertNotAborted();
    const currentModelAfterMode = modeChanged
      ? ((agentClient.getConfigOptions?.() ?? []) as readonly LiveConfigOption[]).find(
          (option) => option.id === modelConfigId
        )?.currentValue
      : liveModelOption?.currentValue;
    if (!modeChanged && !hasPendingConfigUpdates() && currentModelAfterMode === targetModelId) {
      confirmedLegacyModelId = targetModelId;
    } else {
      try {
        await agentClient.unstable_setSessionModel?.(acpSessionId, targetModelId);
        confirmedLegacyModelId = targetModelId;
        modelChanged = true;
      } catch (error) {
        assertNotAborted();
        recordRejection(`model=${JSON.stringify(targetModelId)}`, false);
        logger.debug(
          `[${sessionId}] Failed to set ACP model ${JSON.stringify(targetModelId)}: ${String(error)}`
        );
      }
      assertNotAborted();
    }
  }

  for (const [configId, rawValue] of configOptionEntries) {
    assertNotAborted();
    if (configId === modeConfigId || configId === modelConfigId) {
      continue;
    }
    if (shouldSkipFableFastModeDisable({ modelId: targetModelId, configId, value: rawValue })) {
      continue;
    }
    const liveConfigOptions = (agentClient.getConfigOptions?.() ??
      []) as readonly LiveConfigOption[];
    const resolvedFast = resolveLiveFastModeValue(configId, rawValue, liveConfigOptions);
    if (resolvedFast.skip) {
      logger.debug(
        `[${sessionId}] Skipping unsupported ACP speed option ${configId}=${formatAcpConfigValueForLog(configId, rawValue)} for model=${targetModelId ?? 'current'}`
      );
      continue;
    }
    const value = resolvedFast.value;
    const liveOption = liveConfigOptions.find((option) => option.id === configId);
    if (
      config.agentType === 'sorbet' &&
      !hasPendingConfigUpdates() &&
      liveConfigOptions.length > 0
    ) {
      if (
        !liveOption &&
        (configId === ACP_THOUGHT_LEVEL_CATEGORY ||
          isPerModelControlConfigId(configId) ||
          isAcpThoughtLevelConfigOption({ id: configId }))
      ) {
        logger.debug(
          `[${sessionId}] Skipping unadvertised Sorbet thought_level option ${configId}=${formatAcpConfigValueForLog(configId, value)}`
        );
        continue;
      }
      if (
        liveOption?.type === 'select' &&
        typeof value === 'string' &&
        isAcpThoughtLevelConfigOption({
          id: liveOption.id,
          category: liveOption.category ?? undefined,
        })
      ) {
        const allowed = collectLiveSelectOptionValues(liveOption);
        if (allowed.size > 0 && !allowed.has(value)) {
          logger.debug(
            `[${sessionId}] Skipping unsupported Sorbet thought_level rung ${configId}=${formatAcpConfigValueForLog(configId, value)}`
          );
          continue;
        }
      }
    }
    if (
      !modeChanged &&
      !modelChanged &&
      !hasPendingConfigUpdates() &&
      liveOption?.currentValue === value
    ) {
      continue;
    }
    try {
      await agentClient.setSessionConfigOption(acpSessionId, configId, value);
    } catch (error) {
      assertNotAborted();
      recordRejection(
        `${configId}=${formatAcpConfigValueForLog(configId, value)}`,
        suppressKnownRunConfigWarnings && isKnownRunConfigOption(configId, agentConfigOptions)
      );
      logger.debug(`[${sessionId}] Failed to set ACP config option ${configId}: ${String(error)}`);
    }
    assertNotAborted();
  }

  assertNotAborted();
  logger.debug(`[${sessionId}] applyAcpSessionRunConfig completed`);
  const runtimeConfigPatch = getAcpRuntimeConfigPatchFromOptions(
    acpSessionId,
    agentClient.getConfigOptions()
  );
  const availableCommands = agentClient.getAvailableCommands();
  if (availableCommands !== undefined) runtimeConfigPatch.availableCommands = availableCommands;
  if (confirmedLegacyModeId && !runtimeConfigPatch.modeId) {
    const liveCurrentModeId = (
      agentClient as { getCurrentModeId?: () => string | undefined }
    ).getCurrentModeId?.();
    runtimeConfigPatch.modeId = liveCurrentModeId ?? confirmedLegacyModeId;
  }
  if (confirmedLegacyModelId && !runtimeConfigPatch.modelId) {
    runtimeConfigPatch.modelId = confirmedLegacyModelId;
  }
  return {
    rejectedSelections,
    warningSelections,
    runtimeConfigPatch,
  };
}
