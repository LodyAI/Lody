import { requestSealedAgentConfig } from '@lody/loro-streams-rpc';
import {
  AgentConfigRpcResultSchema,
  isWorkspaceServicePrincipalForWorkspace,
  machineOwnsAgentConfig,
  type AgentConfigControlOperation,
  type AgentConfigControlResult,
  type AgentConfigExchangeParams,
  type MachineMeta,
  type OwnerAgentConfigView,
  type WorkspaceId,
} from '@lody/shared';
import type { LocalMachineRpcRequest } from '@lody/shared/local-machine-rpc';
import { localMachineRpc, withMachineRpcClient, type AuthContext } from '@/lib/command-runtime';
import type { LoroDocumentManager } from '@/lib/loro/doc';
import type { WorkspaceSummary } from '@/lib/workspace';

type AgentControlSuccess = Extract<AgentConfigControlResult, { ok: true }>;
export type MachineAgentControl = (
  operation: AgentConfigControlOperation
) => Promise<AgentControlSuccess>;

const TIMEOUT_MS = 30_000;

/** How a command changes `machine`'s Agents: through the machine, which alone stores them. */
export function openMachineAgentControl(args: {
  auth: AuthContext;
  workspace: WorkspaceSummary;
  manager: LoroDocumentManager;
  machine: MachineMeta;
}): MachineAgentControl {
  const { auth, workspace, manager, machine } = args;
  const request = (
    params: AgentConfigControlOperation | AgentConfigExchangeParams
  ): LocalMachineRpcRequest => ({
    workspaceId: workspace.id,
    machineId: machine.id,
    method: 'machine/agent-config',
    params,
    timeoutMs: TIMEOUT_MS,
  });
  return async (operation) => {
    if (!machineOwnsAgentConfig(machine))
      throw new Error(`Update Lody on ${machine.name}, then start it and try again.`);
    const outcome =
      machine.id === auth.machineId
        ? await requestLocally(request(operation))
        : workspace.contentMode === 'e2ee'
          ? await requestRemotely(manager, workspace.id as WorkspaceId, machine, operation, request)
          : await requestOrdinary(auth, workspace.id as WorkspaceId, machine, operation);
    if (!outcome.ok) throw new Error(outcome.error);
    return outcome;
  };
}

/** Changes this computer's Agents through its running daemon. */
export const requestOwnMachineAgents =
  (workspaceId: string, machineId: string) =>
  (operation: AgentConfigControlOperation): Promise<AgentConfigControlResult> =>
    requestLocally({
      workspaceId,
      machineId,
      method: 'machine/agent-config',
      params: operation,
      timeoutMs: TIMEOUT_MS,
    });

async function requestLocally(request: LocalMachineRpcRequest): Promise<AgentConfigControlResult> {
  const result = AgentConfigRpcResultSchema.parse(
    await localMachineRpc(request, { timeoutMs: TIMEOUT_MS })
  );
  if (result.action !== 'operation') throw new Error('The daemon answered a different request.');
  return result.outcome;
}

/** The machine cannot tell who asks on this route; the owner check only explains the rule early. */
async function requestOrdinary(
  auth: AuthContext,
  workspaceId: WorkspaceId,
  machine: MachineMeta,
  operation: AgentConfigControlOperation
): Promise<AgentConfigControlResult> {
  if (
    machine.ownerUserId &&
    machine.ownerUserId !== auth.userId &&
    !isWorkspaceServicePrincipalForWorkspace(machine.ownerUserId, workspaceId)
  )
    throw new Error(`Only the owner of ${machine.name} can change its Agents.`);
  return await withMachineRpcClient({ auth, workspaceId, machineId: machine.id }, (client) =>
    client.requestMachineAgentConfig(operation)
  ).catch((error: unknown) => {
    throw new Error(`${machine.name} did not answer. It must be online to change its Agents.`, {
      cause: error,
    });
  });
}

async function requestRemotely(
  manager: LoroDocumentManager,
  workspaceId: WorkspaceId,
  machine: MachineMeta,
  operation: AgentConfigControlOperation,
  request: (params: AgentConfigExchangeParams) => LocalMachineRpcRequest
): Promise<AgentConfigControlResult> {
  try {
    return await requestSealedAgentConfig({
      workspaceId,
      machineId: machine.id,
      operation,
      send: async (params) => {
        let requesterDevice = '';
        const response = await manager.requestEncryptedFeature(request(params), (device) => {
          requesterDevice = device;
        });
        if (!response)
          throw new Error(
            `${machine.name} did not answer. It must be online to change its Agents.`
          );
        return { requesterDevice, response };
      },
    });
  } catch (error) {
    if (error instanceof Error && error.message === 'e2ee_machine_not_owned')
      throw new Error(`Only the owner of ${machine.name} can change its Agents.`, { cause: error });
    throw error;
  }
}

/** The owner's view of one Agent, with the revision an edit must name. */
export async function readMachineAgent(
  control: MachineAgentControl,
  id: string
): Promise<OwnerAgentConfigView> {
  const { configs = [], pendingReview = [] } = await control({ action: 'list' });
  const config = configs.find((entry) => entry.id === id);
  if (config) return config;
  throw new Error(
    pendingReview.some((entry) => entry.id === id)
      ? 'This Agent waits for your review. Open Settings > AI Providers in the Lody app to keep or remove it.'
      : 'This Agent no longer exists on its machine.'
  );
}
