import type { LodyExtensionCapabilities } from 'acp-extension-core';

export const MCODE_EXTENSIONS_META_KEY = 'minimax-code/extensions';
export const MCODE_STEER_METHOD = 'mcode/session/steer';
export const MCODE_GOAL_GET_METHOD = 'mcode/session/goal/get';
export const MCODE_GOAL_PATCH_METHOD = 'mcode/session/goal/patch';
export const MCODE_GOAL_CLEAR_METHOD = 'mcode/session/goal/clear';
export const MCODE_GOAL_UPDATE_NOTIFICATION = 'mcode/session/goal_update';

export const isBuiltinMcode = (
  agentConfig: { cliType?: string | null; agentType?: string | null } | undefined
): boolean => agentConfig?.cliType === 'builtin' && agentConfig.agentType === 'mcode';

export const MCODE_CLIENT_EXTENSIONS_META = {
  [MCODE_EXTENSIONS_META_KEY]: { version: 1, notifications: true },
} as const;

export function readMcodeExtensionMethods(
  meta: Record<string, unknown> | null | undefined
): readonly string[] {
  const extensions = meta?.[MCODE_EXTENSIONS_META_KEY];
  if (!extensions || typeof extensions !== 'object') return [];
  const methods = (extensions as { methods?: unknown }).methods;
  return Array.isArray(methods) ? methods.filter((m): m is string => typeof m === 'string') : [];
}

export function withMcodeGoalCapability(
  lodyCapabilities: LodyExtensionCapabilities,
  mcodeMethods: readonly string[]
): LodyExtensionCapabilities {
  if (lodyCapabilities.goal) return lodyCapabilities;
  const controlActions = [
    ...(mcodeMethods.includes(MCODE_GOAL_PATCH_METHOD) ? (['pause'] as const) : []),
    ...(mcodeMethods.includes(MCODE_GOAL_CLEAR_METHOD) ? (['clear'] as const) : []),
  ];
  if (controlActions.length === 0) return lodyCapabilities;
  return {
    ...lodyCapabilities,
    goal: {
      version: 1,
      actions: controlActions,
      controlActions,
      promptActions: [],
    },
  };
}

type McodeGoal = {
  objective?: unknown;
  status?: unknown;
  tokenBudget?: unknown;
  tokensUsed?: unknown;
  timeUsedSeconds?: unknown;
  createdAt?: unknown;
  updatedAt?: unknown;
};

const LODY_GOAL_STATUSES = new Set(['active', 'paused', 'blocked', 'limited', 'complete']);

function toLodyGoalStatus(status: unknown): string | undefined {
  if (typeof status !== 'string') return undefined;
  if (LODY_GOAL_STATUSES.has(status)) return status;
  if (status === 'budget_limited' || status === 'usage_limited') return 'limited';
  return undefined;
}

const msToEpochSeconds = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value / 1000 : undefined;

export function toLodyGoalSnapshot(goal: unknown): Record<string, unknown> | null | undefined {
  if (goal === null) return null;
  if (!goal || typeof goal !== 'object') return undefined;
  const mcodeGoal = goal as McodeGoal;
  const status = toLodyGoalStatus(mcodeGoal.status);
  if (typeof mcodeGoal.objective !== 'string' || !status) return undefined;
  const createdAtEpochSeconds = msToEpochSeconds(mcodeGoal.createdAt);
  const updatedAtEpochSeconds = msToEpochSeconds(mcodeGoal.updatedAt);
  return {
    objective: mcodeGoal.objective,
    status,
    ...(mcodeGoal.tokenBudget === null || typeof mcodeGoal.tokenBudget === 'number'
      ? { tokenBudget: mcodeGoal.tokenBudget }
      : {}),
    ...(typeof mcodeGoal.tokensUsed === 'number' ? { tokensUsed: mcodeGoal.tokensUsed } : {}),
    ...(typeof mcodeGoal.timeUsedSeconds === 'number'
      ? { timeUsedSeconds: mcodeGoal.timeUsedSeconds }
      : {}),
    ...(createdAtEpochSeconds !== undefined ? { createdAtEpochSeconds } : {}),
    ...(updatedAtEpochSeconds !== undefined ? { updatedAtEpochSeconds } : {}),
  };
}

export function translateMcodeGoalUpdate(
  method: string,
  params: Record<string, unknown>
): { sessionId: string; update: Record<string, unknown> } | undefined {
  const logicalMethod = method.startsWith('_') ? method.slice(1) : method;
  if (logicalMethod !== MCODE_GOAL_UPDATE_NOTIFICATION) return undefined;
  if (typeof params.sessionId !== 'string') return undefined;
  const goal = toLodyGoalSnapshot(params.goal);
  if (goal === undefined) return undefined;
  return {
    sessionId: params.sessionId,
    update: { sessionUpdate: 'session_info_update', _meta: { lody: { goal } } },
  };
}

export function steerPromptToText(
  prompt: readonly { type?: string; text?: string }[]
): string | undefined {
  if (prompt.length === 0) return undefined;
  const parts: string[] = [];
  for (const block of prompt) {
    if (block.type !== 'text' || typeof block.text !== 'string') return undefined;
    parts.push(block.text);
  }
  const text = parts.join('\n');
  return text.trim() ? text : undefined;
}

const errorCode = (error: unknown): unknown =>
  error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;

const errorText = (error: unknown): string => {
  if (!error || typeof error !== 'object') return '';
  const { message, data } = error as { message?: unknown; data?: unknown };
  return `${typeof message === 'string' ? message : ''} ${data ? JSON.stringify(data) : ''}`;
};

export function isMcodeSteerRefusal(error: unknown): boolean {
  const code = errorCode(error);
  const text = errorText(error);
  if (code === -32602) {
    return /before steering was admitted|requires an admitted, active ACP prompt Turn/.test(text);
  }
  return (
    code === -32603 && text.includes('local_session_busy') && text.includes('nothing was queued')
  );
}

type RawRequester = {
  rawRequest<Response = unknown, Params = unknown>(
    method: string,
    params?: Params,
    options?: { readonly signal?: AbortSignal }
  ): Promise<Response>;
};

const LODY_SESSION_GOAL_METHOD = '_lody/session/goal';

export function installMcodeGoalRequestTranslation(connection: RawRequester): void {
  const original = connection.rawRequest.bind(connection);
  connection.rawRequest = async <Response = unknown, Params = unknown>(
    method: string,
    params?: Params,
    options?: { readonly signal?: AbortSignal }
  ): Promise<Response> => {
    if (method !== LODY_SESSION_GOAL_METHOD) {
      return original<Response, Params>(method, params, options);
    }
    const request = (params ?? {}) as { sessionId?: unknown; action?: unknown };
    const sessionId = request.sessionId;
    if (request.action === 'pause') {
      const response = (await original(
        MCODE_GOAL_PATCH_METHOD,
        { sessionId, status: 'paused' },
        options
      )) as { goal?: unknown } | undefined;
      return { goal: toLodyGoalSnapshot(response?.goal ?? null) ?? null } as Response;
    }
    if (request.action === 'clear') {
      const response = (await original(MCODE_GOAL_CLEAR_METHOD, { sessionId }, options)) as
        | { cleared?: unknown }
        | undefined;
      if (response?.cleared === false) {
        const current = (await original(MCODE_GOAL_GET_METHOD, { sessionId }, options)) as
          | { goal?: unknown }
          | undefined;
        return { goal: toLodyGoalSnapshot(current?.goal ?? null) ?? null } as Response;
      }
      return { goal: null } as Response;
    }
    throw new Error(
      `[ACP_GOAL_UNSUPPORTED] MiniMax Code does not support goal action ${String(request.action)} out of band`
    );
  };
}
