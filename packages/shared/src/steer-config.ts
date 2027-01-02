import {
  ACP_BEHAVIOR_PLAN_CONFIG_ID,
  ACP_COLLABORATION_MODE_CONFIG_ID,
  ACP_COLLABORATION_MODE_DEFAULT_VALUE,
  ACP_CONFIG_OPTION_OFF_VALUE,
  isAcpFastModeConfigId,
  LODY_PLAN_MODE_CONFIG_ID,
  normalizeAcpSpeedTierValue,
} from './acp-run-config';
import type {
  AcpCapabilityCacheEntry,
  AcpConfigOptionValue,
  AcpSteerConfigPolicy,
  AgentConfigCliType,
} from './ai';
import type { AgentConfigId, McpServerId } from './ids';
import { normalizeSessionTurnInputConfig } from './message-schemas';
import { isAgentIdentityDifferent } from './session-agent-switch';

export const resolveEffectiveSteerConfigPolicy = (
  capability: Pick<AcpCapabilityCacheEntry, 'steerConfigPolicy'> | undefined
): AcpSteerConfigPolicy => (capability?.steerConfigPolicy === 'apply' ? 'apply' : 'active');

export type SteerTurnConfigSnapshot = {
  readonly agentConfigId?: AgentConfigId | string | null;
  readonly cliType?: string | null;
  readonly agentType?: string | null;
  readonly modeId?: string | null;
  readonly modelId?: string | null;
  readonly configOptionValues?: Readonly<Record<string, AcpConfigOptionValue>>;
  readonly mcpServerIds?: readonly (McpServerId | string)[];
};

const trimmed = (v: unknown): string | undefined => {
  if (typeof v !== 'string') return undefined;
  const t = v.trim();
  return t.length > 0 ? t : undefined;
};

const configValMatches = (id: string, a: AcpConfigOptionValue, b: AcpConfigOptionValue): boolean =>
  a === b ||
  (isAcpFastModeConfigId(id) &&
    normalizeAcpSpeedTierValue(a) !== undefined &&
    normalizeAcpSpeedTierValue(a) === normalizeAcpSpeedTierValue(b));

const isDefaultOff = (id: string, v: AcpConfigOptionValue): boolean =>
  isAcpFastModeConfigId(id)
    ? normalizeAcpSpeedTierValue(v) === ACP_CONFIG_OPTION_OFF_VALUE
    : id === LODY_PLAN_MODE_CONFIG_ID
      ? v === false
      : id === ACP_BEHAVIOR_PLAN_CONFIG_ID
        ? v === ACP_CONFIG_OPTION_OFF_VALUE || v === false
        : id === ACP_COLLABORATION_MODE_CONFIG_ID && v === ACP_COLLABORATION_MODE_DEFAULT_VALUE;

const isToggleOrPlanId = (id: string): boolean =>
  isAcpFastModeConfigId(id) ||
  id === LODY_PLAN_MODE_CONFIG_ID ||
  id === ACP_BEHAVIOR_PLAN_CONFIG_ID ||
  id === ACP_COLLABORATION_MODE_CONFIG_ID;

const readOptString = (
  opts: Readonly<Record<string, AcpConfigOptionValue>> | undefined,
  ...keys: string[]
): string | undefined => {
  for (const key of keys) {
    const val = trimmed(opts?.[key]);
    if (val) return val;
  }
  return undefined;
};

export const findSteerConfigMismatchBetweenTurns = (args: {
  readonly candidate: SteerTurnConfigSnapshot;
  readonly active: SteerTurnConfigSnapshot | null | undefined;
  readonly configPolicy: AcpSteerConfigPolicy;
}): string | null => {
  const { candidate, active, configPolicy } = args;
  if (!active) return null;

  if (
    isAgentIdentityDifferent({
      base: {
        agentConfigId: trimmed(active.agentConfigId) as AgentConfigId | undefined,
        cliType: trimmed(active.cliType) as AgentConfigCliType | undefined,
        agentType: trimmed(active.agentType),
      },
      candidate: {
        agentConfigId: trimmed(candidate.agentConfigId) as AgentConfigId | undefined,
        cliType: trimmed(candidate.cliType) as AgentConfigCliType | undefined,
        agentType: trimmed(candidate.agentType),
      },
    })
  ) {
    return 'The agent changed, so this message needs a new turn.';
  }

  if (candidate.mcpServerIds !== undefined && active.mcpServerIds !== undefined) {
    const req = new Set(candidate.mcpServerIds.map((id) => id.trim()).filter(Boolean));
    const act = new Set(active.mcpServerIds.map((id) => id.trim()).filter(Boolean));
    if (req.size !== act.size || [...req].some((id) => !act.has(id))) {
      return 'The MCP selection or configuration changed, so this message needs a new turn.';
    }
  }

  if (configPolicy === 'apply') return null;

  const activeOpts = active.configOptionValues ?? {};
  const reqModel = trimmed(candidate.modelId) ?? readOptString(candidate.configOptionValues, 'model');
  const actModel = trimmed(active.modelId) ?? readOptString(activeOpts, 'model');
  if (reqModel && actModel && reqModel !== actModel) {
    return `model requested ${reqModel}, active ${actModel}`;
  }

  const reqMode =
    trimmed(candidate.modeId) ??
    readOptString(candidate.configOptionValues, 'mode', 'permission_mode');
  const actMode = trimmed(active.modeId) ?? readOptString(activeOpts, 'mode', 'permission_mode');
  if (reqMode && actMode && reqMode !== actMode) {
    return `mode requested ${reqMode}, active ${actMode}`;
  }

  for (const [id, req] of Object.entries(candidate.configOptionValues ?? {})) {
    if (id === 'model' && reqModel && req === reqModel) continue;
    if ((id === 'mode' || id === 'permission_mode') && reqMode && req === reqMode) continue;
    const act = activeOpts[id];
    if (act !== undefined) {
      if (!configValMatches(id, req, act)) return `config ${id} requested ${req}, active ${act}`;
    } else if (isToggleOrPlanId(id) && !isDefaultOff(id, req)) {
      return `config ${id} requested ${req}, active off`;
    }
  }
  return null;
};

export type ActiveTurnHistoryRow = {
  readonly id: string;
  readonly role: unknown;
  readonly status?: unknown;
  readonly userTurnId?: unknown;
  readonly inputConfig?: unknown;
};

const WAITING_STATUSES = new Set([
  'pending',
  'pending_apply',
  'seen',
  'prepared',
  'canceled',
  'delivery_unknown',
]);

const findLastIdx = <T>(list: readonly T[], pred: (item: T) => boolean, end = list.length): number => {
  for (let i = Math.min(end, list.length) - 1; i >= 0; i -= 1) {
    if (pred(list[i]!)) return i;
  }
  return -1;
};

export const resolveActiveTurnRunConfig = (args: {
  readonly history: readonly ActiveTurnHistoryRow[];
  readonly activeAssistantTurnId: string | null | undefined;
  readonly acpRuntimeConfig: unknown;
  readonly sessionAcpSessionId?: string | null;
  readonly sessionAgent?: Pick<SteerTurnConfigSnapshot, 'agentConfigId' | 'cliType' | 'agentType'>;
}): SteerTurnConfigSnapshot | null => {
  const { history, activeAssistantTurnId, acpRuntimeConfig, sessionAcpSessionId, sessionAgent } =
    args;
  const targetId = trimmed(activeAssistantTurnId);
  const assistantIdx = targetId
    ? findLastIdx(history, (r) => r.role === 'assistant' && r.id === targetId)
    : -1;
  const linkedUserId = assistantIdx >= 0 ? trimmed(history[assistantIdx]?.userTurnId) : undefined;
  const linkedIdx = linkedUserId
    ? findLastIdx(history, (r) => r.role === 'user' && r.id === linkedUserId)
    : -1;
  const userIdx =
    linkedIdx >= 0
      ? linkedIdx
      : findLastIdx(
          history,
          (r) =>
            r.role === 'user' &&
            !(typeof r.status === 'string' && WAITING_STATUSES.has(r.status)),
          assistantIdx >= 0 ? assistantIdx : history.length
        );
  const userRow = userIdx >= 0 ? history[userIdx] : undefined;

  const turnCfg = userRow ? normalizeSessionTurnInputConfig(userRow.inputConfig) : undefined;
  const rt =
    acpRuntimeConfig && typeof acpRuntimeConfig === 'object' && !Array.isArray(acpRuntimeConfig)
      ? (acpRuntimeConfig as Record<string, unknown>)
      : null;
  const rtMatches =
    rt !== null &&
    ((userRow != null && trimmed(rt.basedOnUserTurnId) === userRow.id) ||
      (trimmed(sessionAcpSessionId) !== undefined &&
        trimmed(rt.acpSessionId) === trimmed(sessionAcpSessionId)));

  const rtOpts: Record<string, AcpConfigOptionValue> = {};
  if (
    rtMatches &&
    rt.configOptionValues &&
    typeof rt.configOptionValues === 'object' &&
    !Array.isArray(rt.configOptionValues)
  ) {
    for (const [k, v] of Object.entries(rt.configOptionValues)) {
      if (typeof v === 'string' || typeof v === 'boolean') rtOpts[k] = v;
    }
  }
  if (!turnCfg && !rtMatches) return null;

  const configOptionValues = { ...(turnCfg?.configOptionValues ?? {}), ...rtOpts };
  return {
    agentConfigId: turnCfg?.agentConfigId ?? sessionAgent?.agentConfigId ?? undefined,
    cliType: turnCfg?.cliType ?? sessionAgent?.cliType ?? undefined,
    agentType: turnCfg?.agentType ?? sessionAgent?.agentType ?? undefined,
    modeId: (rtMatches ? trimmed(rt.modeId) : undefined) ?? turnCfg?.modeId ?? undefined,
    modelId: (rtMatches ? trimmed(rt.modelId) : undefined) ?? turnCfg?.modelId ?? undefined,
    ...(Object.keys(configOptionValues).length > 0 ? { configOptionValues } : {}),
    ...(turnCfg?.mcpServerIds !== undefined ? { mcpServerIds: turnCfg.mcpServerIds } : {}),
  };
};
