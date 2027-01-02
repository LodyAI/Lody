import type { LodyRateLimitsCapability } from 'acp-extension-core';
import {
  deriveModelReasoningEffortsFromLegacyModelIds,
  readAcpModelCapabilitiesMeta,
  resolveDeclaredEffortSupport,
  type AcpModelControls,
  type AcpCommandSummary,
  type AcpConfigOptionSummary,
  type AcpSteerConfigPolicy,
  type SessionGoalAction,
} from '@lody/shared';
import type {
  SessionConfigOption,
  SessionConfigSelectGroup,
} from '@/agent/drivers/protocol-driver';
import { z } from 'zod';
import { filterAcpConfigOptions } from '@/agent/acp-config-option-filter';
import { getAntigravityQuotaCapability } from './antigravity-quota';

export type AcpCapabilitiesResult = {
  modes: Array<{ id: string; name: string; description?: string }>;
  models: Array<{ modelId: string; name?: string; description?: string }>;
  configOptions?: AcpConfigOptionSummary[];
  availableCommands?: AcpCommandSummary[];
  sessionFork: boolean;
  acknowledgedSteer: boolean;
  steerConfigPolicy?: AcpSteerConfigPolicy;
  sessionTitle?: boolean;
  /** Runtime advertised standard ACP `sessionCapabilities.systemPrompt`. */
  systemPrompt?: boolean;
  rateLimits?: LodyRateLimitsCapability;
  goalActions?: SessionGoalAction[];
  modelReasoningEfforts?: Record<string, string[]>;
  /** Every model's controls, from the adapter's `_meta.lody.modelCapabilities`. */
  modelCapabilities?: Record<string, AcpModelControls>;
};

function isSelectGroup(item: unknown): item is SessionConfigSelectGroup {
  return typeof item === 'object' && item !== null && 'group' in item;
}

/** Normalize ACP session config options into the flattened cache representation. */
export function normalizeConfigOptions(
  raw: SessionConfigOption[] | null | undefined
): AcpConfigOptionSummary[] | undefined {
  if (!raw || raw.length === 0) {
    return undefined;
  }
  const supported = filterAcpConfigOptions(raw);
  if (supported.length === 0) {
    return undefined;
  }
  const normalized = supported.flatMap((opt) => {
    if (opt.type === 'boolean') {
      return {
        id: opt.id,
        name: opt.name,
        description: opt.description ?? undefined,
        category: opt.category ?? undefined,
        type: 'boolean' as const,
        currentValue: opt.currentValue,
        options: [],
      };
    }

    if (!Array.isArray(opt.options)) {
      return [];
    }
    const flatOptions: AcpConfigOptionSummary['options'] = [];
    for (const entry of opt.options) {
      if (isSelectGroup(entry)) {
        for (const child of entry.options) {
          flatOptions.push({
            value: child.value,
            name: child.name,
            description: child.description ?? undefined,
            group: entry.name,
          });
        }
      } else {
        flatOptions.push({
          value: entry.value,
          name: entry.name,
          description: entry.description ?? undefined,
        });
      }
    }
    return {
      id: opt.id,
      name: opt.name,
      description: opt.description ?? undefined,
      category: opt.category ?? undefined,
      type: 'select' as const,
      currentValue: opt.currentValue,
      options: flatOptions,
    };
  });
  return normalized.length > 0 ? normalized : undefined;
}

const zLegacySessionModels = z.object({
  models: z
    .object({
      currentModelId: z.string().nullish(),
      availableModels: z
        .array(
          z.object({
            modelId: z.string(),
            name: z.string().nullish(),
            description: z.string().nullish(),
          })
        )
        .nullish(),
    })
    .nullish(),
});

export type LegacySessionModelState = {
  currentModelId?: string;
  availableModels: AcpCapabilitiesResult['models'];
};

const zSessionAvailableCommands = z.object({
  availableCommands: z
    .array(
      z.object({
        name: z.string(),
        description: z.string().nullish(),
        kind: z.enum(['command', 'skill']).nullish(),
        inputHint: z.string().nullish(),
        input: z
          .object({
            hint: z.string().nullish(),
          })
          .nullish(),
      })
    )
    .nullish(),
});

/** Read the pre-configOptions model state without accepting vendor-specific metadata. */
export function readLegacySessionModelState(
  sessionResponse: unknown
): LegacySessionModelState | undefined {
  const parsed = zLegacySessionModels.safeParse(sessionResponse);
  const modelState = parsed.success ? parsed.data.models : undefined;
  if (!modelState) {
    return undefined;
  }
  return {
    currentModelId: modelState.currentModelId ?? undefined,
    availableModels: (modelState.availableModels ?? []).map((model) => ({
      modelId: model.modelId,
      name: model.name ?? undefined,
      description: model.description ?? undefined,
    })),
  };
}

export function readSessionAvailableCommands(
  sessionResponse: unknown
): AcpCapabilitiesResult['availableCommands'] {
  const parsed = zSessionAvailableCommands.safeParse(sessionResponse);
  if (!parsed.success || parsed.data.availableCommands == null) {
    return undefined;
  }
  return parsed.data.availableCommands.map((command) => {
    const hint = command.inputHint ?? command.input?.hint ?? undefined;
    return {
      name: command.name,
      ...(command.description != null ? { description: command.description } : {}),
      ...(command.kind ? { kind: command.kind } : {}),
      ...(hint ? { inputHint: hint } : {}),
    };
  });
}

type AcpSessionCapabilitiesResponse = {
  modes?: {
    availableModes?: Array<{ id: string; name: string; description?: string | null }> | null;
  } | null;
  configOptions?: SessionConfigOption[] | null;
  /** Session-response meta; adapters publish Lody-owned contracts here. */
  _meta?: Record<string, unknown> | null;
};

const zReasoningEffortsMap = z.record(z.string(), z.array(z.string()));

const zLodySessionResponseMeta = z.object({
  _meta: z
    .object({
      'ai.lody/model_reasoning_efforts': zReasoningEffortsMap.nullish(),
      lody: z
        .object({
          modelReasoningEfforts: zReasoningEffortsMap.optional(),
          modelConfigOptions: z.record(z.string(), z.array(z.unknown())).optional(),
        })
        .nullish(),
    })
    .nullish(),
});

/**
 * Per-model config options an adapter published directly on the session response
 * under `_meta.lody.modelConfigOptions`, avoiding O(N) model-switch probe RPCs.
 */
export function readLodyModelConfigOptions(
  sessionResponse: unknown
): Record<string, AcpConfigOptionSummary[]> | undefined {
  const parsed = zLodySessionResponseMeta.safeParse(sessionResponse);
  const rawMap = parsed.success ? parsed.data._meta?.lody?.modelConfigOptions : undefined;
  if (!rawMap) return undefined;
  const normalized: Record<string, AcpConfigOptionSummary[]> = {};
  for (const [modelId, rawOptions] of Object.entries(rawMap)) {
    const entry = normalizeConfigOptions(rawOptions as SessionConfigOption[]);
    if (entry && entry.length > 0) {
      normalized[modelId] = entry;
    }
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

/**
 * Per-model reasoning-effort ladders an adapter published under the Lody-owned
 * "_meta.lody" (or V2 "_meta['ai.lody/model_reasoning_efforts']") session-response
 * namespace (the Grok adapter does; agents that publish no per-model information
 * have none and stay undefined).
 */
export function readLodyModelReasoningEfforts(
  sessionResponse: unknown
): Record<string, string[]> | undefined {
  const parsed = zLodySessionResponseMeta.safeParse(sessionResponse);
  const map = parsed.success
    ? (parsed.data._meta?.['ai.lody/model_reasoning_efforts'] ??
      parsed.data._meta?.lody?.modelReasoningEfforts)
    : undefined;
  return map && Object.keys(map).length > 0 ? map : undefined;
}

const deriveModelReasoningEffortsFromDeclaredCapabilities = (
  modelCapabilities: Record<string, AcpModelControls> | undefined,
  agent?: { cliType: string; agentType: string }
): Record<string, string[]> | undefined => {
  if (!modelCapabilities) return undefined;
  const derived: Record<string, string[]> = {};
  const source = { ...agent, declaredModelControls: modelCapabilities };
  for (const modelId of Object.keys(modelCapabilities)) {
    const support = resolveDeclaredEffortSupport(source, modelId);
    if (support.state === 'supported') {
      derived[modelId] = support.values;
    } else if (support.state === 'unsupported') {
      derived[modelId] = [];
    }
  }
  return Object.keys(derived).length > 0 ? derived : undefined;
};

/**
 * Only builtin Codex encodes reasoning effort into its legacy model ids
 * (`gpt-5.6-sol[xhigh]`). Other agents use the same bracket syntax for
 * unrelated variants — Claude's `opus[1m]` is a context window — so the
 * legacy derivation must not read those as effort ladders.
 */
const usesCodexModelEffortIds = (agent?: { cliType: string; agentType: string }): boolean =>
  agent?.cliType === 'builtin' && agent.agentType === 'codex';

/** Normalize probe and real-session capabilities, including Lody-owned compatibility readers. */
export function normalizeAcpSessionCapabilities(
  sessionResponse: AcpSessionCapabilitiesResponse,
  lifecycleCapabilities: {
    sessionFork?: boolean;
    acknowledgedSteer?: boolean;
    steerConfigPolicy?: AcpSteerConfigPolicy;
    sessionTitle?: boolean;
    systemPrompt?: boolean;
    rateLimits?: LodyRateLimitsCapability;
    goalActions?: SessionGoalAction[];
    /** The agent that answered; selects provider compatibility and legacy model effort ids. */
    agent?: { cliType: string; agentType: string };
  } = {}
): AcpCapabilitiesResult {
  const legacyModes = (sessionResponse.modes?.availableModes ?? []).map((mode) => ({
    id: mode.id,
    name: mode.name,
    description: mode.description ?? undefined,
  }));
  const configOptions = normalizeConfigOptions(sessionResponse.configOptions);
  const hasExplicitPermissionOption = Boolean(
    configOptions?.some(
      (option) =>
        option.type === 'select' &&
        (option.id === 'permission_mode' || option.category === '_permission')
    )
  );
  const modeOption = !hasExplicitPermissionOption
    ? configOptions?.find(
        (option) =>
          option.category === 'mode' && option.type === 'select' && option.id !== 'interaction_mode'
      )
    : undefined;
  const modesFromConfigOptions = (modeOption?.options ?? []).map((option) => ({
    id: option.value,
    name: option.name,
    description: option.description,
  }));
  const modes = legacyModes.length > 0 ? legacyModes : modesFromConfigOptions;
  const modelOption = configOptions?.find((option) => option.category === 'model');
  const modelsFromConfigOptions = (modelOption?.options ?? []).map((option) => ({
    modelId: option.value,
    name: option.name,
    description: option.description,
  }));
  const legacyModels = readLegacySessionModelState(sessionResponse)?.availableModels ?? [];
  const models = modelsFromConfigOptions.length > 0 ? modelsFromConfigOptions : legacyModels;
  const availableCommands = readSessionAvailableCommands(sessionResponse);
  const modelCapabilities = readAcpModelCapabilitiesMeta(sessionResponse);
  // `configOptions` only describes the model that is current right now — agents
  // rebuild the effort/fast options on every model switch. Three sources expose
  // the model-independent view: `_meta.lody.modelCapabilities` (Codex/Claude),
  // the legacy `model[effort]` list (Codex V1), and the Lody "_meta.lody" map
  // the adapter translates vendor metadata into (Grok). Populating
  // `modelReasoningEfforts` from `modelCapabilities` preserves backward
  // compatibility for older clients that predate `acpModelCapability` rows.
  const modelReasoningEfforts = {
    ...deriveModelReasoningEffortsFromDeclaredCapabilities(
      modelCapabilities,
      lifecycleCapabilities.agent
    ),
    ...readLodyModelReasoningEfforts(sessionResponse),
    ...(usesCodexModelEffortIds(lifecycleCapabilities.agent)
      ? deriveModelReasoningEffortsFromLegacyModelIds(legacyModels.map((model) => model.modelId))
      : undefined),
  };

  return {
    modes,
    models,
    configOptions,
    availableCommands,
    sessionFork: lifecycleCapabilities.sessionFork === true,
    acknowledgedSteer: lifecycleCapabilities.acknowledgedSteer === true,
    ...(lifecycleCapabilities.acknowledgedSteer === true && lifecycleCapabilities.steerConfigPolicy
      ? { steerConfigPolicy: lifecycleCapabilities.steerConfigPolicy }
      : {}),
    sessionTitle: lifecycleCapabilities.sessionTitle === true,
    systemPrompt: lifecycleCapabilities.systemPrompt === true,
    rateLimits:
      lifecycleCapabilities.rateLimits ??
      getAntigravityQuotaCapability(lifecycleCapabilities.agent),
    ...(lifecycleCapabilities.goalActions?.length
      ? { goalActions: lifecycleCapabilities.goalActions }
      : {}),
    ...(Object.keys(modelReasoningEfforts).length > 0 ? { modelReasoningEfforts } : {}),
    ...(modelCapabilities ? { modelCapabilities } : {}),
  };
}
