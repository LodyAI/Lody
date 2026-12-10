import {
  toAgentConfigDraft,
  type AgentConfigControlOperation,
  type AgentConfigControlResult,
  type AgentConfigDraft,
  type AgentConfigMeta,
  type MachineId,
  type OwnerAgentConfigView,
} from '@lody/shared';
import type { TFunction } from 'i18next';
import type { WorkspaceRuntime } from '@/atoms/runtime';

type AgentRuntime = Pick<WorkspaceRuntime, 'contentMode' | 'requestMachineAgentConfig'>;
type ControlFailure = Extract<AgentConfigControlResult, { ok: false }>;
type ControlSuccess = Extract<AgentConfigControlResult, { ok: true }>;
type SaveOperation = Extract<AgentConfigControlOperation, { action: 'save' }>;

/**
 * Encrypted workspaces keep Agent configuration on its machine. Shared rows only display it
 * there, so nothing may be saved from them.
 */
export const agentsLiveOnMachine = (runtime: Pick<WorkspaceRuntime, 'contentMode'>): boolean =>
  runtime.contentMode === 'e2ee';

export class MachineAgentError extends Error {
  constructor(
    readonly code: ControlFailure['code'],
    message: string
  ) {
    super(message);
    this.name = 'MachineAgentError';
  }
}

/** What an edit started from: its revision, and the stored values it keeps without seeing them. */
export type MachineAgentEdit = {
  readonly revision: number | null;
  readonly keepEnv: readonly string[];
};

export async function controlMachineAgents(
  runtime: AgentRuntime,
  machineId: MachineId,
  operation: AgentConfigControlOperation
): Promise<ControlSuccess> {
  const outcome = await runtime.requestMachineAgentConfig(machineId, operation);
  if (!outcome.ok) throw new MachineAgentError(outcome.code, outcome.error);
  return outcome;
}

export async function readMachineAgentView(
  runtime: AgentRuntime,
  config: Pick<AgentConfigMeta, 'id' | 'machineId'>,
  list: 'configs' | 'pendingReview' = 'configs'
): Promise<OwnerAgentConfigView> {
  const listed = await controlMachineAgents(runtime, config.machineId, { action: 'list' });
  const view = listed[list]?.find((entry) => entry.id === config.id);
  if (!view) throw new MachineAgentError('not-found', 'This Agent no longer exists.');
  return view;
}

/** The whole configuration for an editor; values the machine does not return stay in `keepEnv`. */
export async function loadMachineAgentForEdit(
  runtime: AgentRuntime,
  shown: Pick<AgentConfigMeta, 'id' | 'machineId'>
): Promise<{ config: AgentConfigMeta; edit: MachineAgentEdit }> {
  const { revision, env, ...fields } = await readMachineAgentView(runtime, shown);
  const readable: Record<string, string> = {};
  const keepEnv: string[] = [];
  for (const [name, { value }] of Object.entries(env)) {
    if (value === undefined) keepEnv.push(name);
    else readable[name] = value;
  }
  return {
    config: { ...fields, env: readable } as AgentConfigMeta,
    edit: { revision, keepEnv },
  };
}

/** A save whose answer was lost keeps its operation, so pressing Save again cannot conflict with it. */
const unansweredSaves = new WeakMap<object, Map<string, SaveOperation>>();

export async function saveMachineAgent(
  runtime: AgentRuntime,
  input: { draft: AgentConfigDraft; expectedRevision: number | null; setup?: boolean }
): Promise<number | undefined> {
  const { id, machineId } = input.draft;
  const content = {
    action: 'save' as const,
    expectedRevision: input.expectedRevision,
    // Optional fields that are undefined would not survive the channel either.
    config: JSON.parse(JSON.stringify(input.draft)) as AgentConfigDraft,
    ...(input.setup ? { setup: true } : {}),
  };
  const unanswered = unansweredSaves.get(runtime) ?? new Map<string, SaveOperation>();
  unansweredSaves.set(runtime, unanswered);
  const earlier = unanswered.get(id);
  const repeated =
    earlier &&
    JSON.stringify({ ...content, operationId: earlier.operationId }) === JSON.stringify(earlier);
  const operation: SaveOperation = repeated
    ? earlier
    : { ...content, operationId: crypto.randomUUID() };
  try {
    const { revision } = await controlMachineAgents(runtime, machineId as MachineId, operation);
    unanswered.delete(id);
    return revision;
  } catch (error) {
    if (error instanceof MachineAgentError && error.code !== 'unavailable') unanswered.delete(id);
    else unanswered.set(id, operation);
    throw error;
  }
}

export type AgentConfigPatch = Partial<
  Pick<AgentConfigDraft, 'sessionDefaults' | 'cliType' | 'agentType'>
>;

/** Changes the named fields of what the machine holds now; repeats once if another edit got between. */
export async function patchMachineAgent(
  runtime: AgentRuntime,
  shown: Pick<AgentConfigMeta, 'id' | 'machineId'>,
  patch: (current: AgentConfigDraft) => AgentConfigPatch
): Promise<AgentConfigDraft> {
  const attempt = async () => {
    const view = await readMachineAgentView(runtime, shown);
    const current = toAgentConfigDraft(view);
    const draft = { ...current, ...patch(current) };
    await saveMachineAgent(runtime, { draft, expectedRevision: view.revision });
    return draft;
  };
  try {
    return await attempt();
  } catch (error) {
    if (!(error instanceof MachineAgentError) || error.code !== 'conflict') throw error;
    return await attempt();
  }
}

/** Undefined for a failure that did not come from the machine's Agent store. */
export function machineAgentErrorMessage(error: unknown, t: TFunction): string | undefined {
  if (!(error instanceof MachineAgentError)) return undefined;
  switch (error.code) {
    case 'conflict':
      return t(
        'settings.agent.machineOwned.conflict',
        'This Agent was changed on another device. Close this window and open the Agent again to see the current settings.'
      );
    case 'not-found':
      return t('settings.agent.machineOwned.notFound', 'This Agent no longer exists.');
    case 'invalid':
      return t(
        'settings.agent.machineOwned.invalid',
        'The machine did not accept these settings. Check the values and try again.'
      );
    case 'unavailable':
      return t(
        'settings.agent.machineOwned.unavailable',
        'The machine did not answer. Check that it is online and runs a current version of Lody, then try again.'
      );
  }
}
