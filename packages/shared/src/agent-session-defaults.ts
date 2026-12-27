import {
  ACP_FAST_MODE_CONFIG_IDS,
  ACP_REASONING_EFFORT_CONFIG_ID,
  ACP_THOUGHT_LEVEL_CATEGORY,
  isPerModelControlConfigId,
} from './acp-run-config';
import type { AcpConfigOptionValue } from './ai';

/**
 * Closed set of persisted `configOptionValues` keys scoped to a single model
 * rather than the whole session (effort/thinking and model speed controls).
 */
export type ModelScopedSessionDefaultConfigId =
  | (typeof ACP_FAST_MODE_CONFIG_IDS)[number]
  | typeof ACP_REASONING_EFFORT_CONFIG_ID
  | typeof ACP_THOUGHT_LEVEL_CATEGORY
  | 'effort'
  | 'thinking';

/**
 * Structural run-config defaults input shared by Provider `AgentSessionDefaults`
 * and Bot-level `BotRunConfig`.
 */
export type SessionRunConfigDefaults = {
  readonly modeId?: string;
  readonly modelId?: string;
  readonly configOptionValues?: Readonly<Record<string, AcpConfigOptionValue | undefined>>;
  readonly modelConfigOptionValues?: Readonly<
    Record<string, Readonly<Record<string, AcpConfigOptionValue | undefined>>>
  >;
};

/**
 * Whether an option id in persisted `AgentSessionDefaults.configOptionValues` is
 * scoped to a single model rather than the whole session. Covers built-in effort
 * and speed ids (`reasoning_effort`, `effort`, `thinking`, `thought_level`, `fast-mode`, `fast`).
 */
export const isModelScopedSessionDefaultConfigId = (
  configId: string
): configId is ModelScopedSessionDefaultConfigId =>
  isPerModelControlConfigId(configId) || configId === ACP_THOUGHT_LEVEL_CATEGORY;

/**
 * Resolves the explicitly configured model id from `modelId` or
 * `configOptionValues[modelConfigId]` (default `'model'`).
 */
export function resolveConfiguredModelId(
  config:
    | {
        readonly modelId?: string;
        readonly configOptionValues?: Readonly<Record<string, AcpConfigOptionValue | undefined>>;
      }
    | undefined,
  modelConfigId = 'model'
): string | undefined {
  const direct = config?.modelId?.trim();
  if (direct) return direct;
  const option = config?.configOptionValues?.[modelConfigId];
  return typeof option === 'string' ? option.trim() || undefined : undefined;
}

/**
 * Resolves the effective `configOptionValues` from `SessionRunConfigDefaults` for
 * a specific `targetModelId`:
 * - Session-wide defaults (`mode`, `permission_mode`, `plan_mode`, etc.) always apply.
 * - Legacy flat model-scoped keys in `defaults.configOptionValues` apply only when
 *   `targetModelId` matches `defaults`'s own model (or neither names a model), so one
 *   model's saved `thought_level` / `fast-mode` never leaks onto another model.
 * - `defaults.modelConfigOptionValues[targetModelId]` overlays per-model choices.
 */
export function resolveSessionDefaultConfigOptionValues(
  defaults: SessionRunConfigDefaults | undefined,
  targetModelId: string | undefined
): Record<string, AcpConfigOptionValue> {
  if (!defaults) return {};
  const rawConfigOptionValues = defaults.configOptionValues ?? {};
  const defaultsModelId = resolveConfiguredModelId(defaults);
  const matchesDefaultsModel =
    !defaultsModelId || !targetModelId || targetModelId === defaultsModelId;
  const resolved: Record<string, AcpConfigOptionValue> = {};
  for (const [configId, value] of Object.entries(rawConfigOptionValues)) {
    if (value === undefined) continue;
    if (!matchesDefaultsModel && isModelScopedSessionDefaultConfigId(configId)) {
      continue;
    }
    resolved[configId] = value;
  }
  if (targetModelId) {
    const perModel = defaults.modelConfigOptionValues?.[targetModelId];
    if (perModel) {
      for (const [configId, value] of Object.entries(perModel)) {
        if (value !== undefined) {
          resolved[configId] = value;
        }
      }
    }
  }
  return resolved;
}

/**
 * Fills the gaps of one run configuration with Provider or Bot run-config defaults.
 * Whatever the request names — `modelId`, `configOptionValues.model`, or any
 * config option — stays exactly as requested; a default only supplies what the
 * request left out, and model-scoped defaults never bleed across different models.
 */
export function withAgentSessionDefaults<
  T extends {
    modeId?: string;
    modelId?: string;
    configOptionValues?: Record<string, AcpConfigOptionValue>;
  },
>(config: T, defaults: SessionRunConfigDefaults | undefined): T {
  if (!defaults) return config;
  const explicitModeId =
    config.modeId ??
    (typeof config.configOptionValues?.mode === 'string'
      ? config.configOptionValues.mode
      : undefined);
  const explicitModelId = resolveConfiguredModelId(config);
  const effectiveModelId = explicitModelId ?? resolveConfiguredModelId(defaults);
  const baseValues = resolveSessionDefaultConfigOptionValues(defaults, effectiveModelId);
  const configOptionValues = { ...baseValues, ...config.configOptionValues };
  return {
    ...config,
    ...(explicitModeId || !defaults.modeId ? {} : { modeId: defaults.modeId }),
    ...(explicitModelId || !defaults.modelId ? {} : { modelId: defaults.modelId }),
    ...(Object.keys(configOptionValues).length ? { configOptionValues } : {}),
  };
}
