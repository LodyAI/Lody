import {
  agentConfigExchangeContext,
  AgentConfigControlResultSchema,
  AgentConfigRpcResultSchema,
  AgentConfigSecretEnvelopeSchema,
  RpcSecretPublicKeyV2Schema,
  type AgentConfigControlOperation,
  type AgentConfigControlResult,
  type AgentConfigExchangeParams,
  type AgentConfigRpcResult,
} from '@lody/shared';
import type { LocalMachineRpcResponse } from '@lody/shared/local-machine-rpc';
import { createRpcSecretRecipient, encryptRpcSecret } from './rpc-secret';

type SealedAgentConfigRequest = {
  workspaceId: string;
  machineId: string;
  operation: AgentConfigControlOperation;
  /** Signs and sends one request; `expectedDevice` pins both requests to one device. */
  send(
    params: AgentConfigExchangeParams,
    expectedDevice?: string
  ): Promise<{ requesterDevice: string; response: LocalMachineRpcResponse }>;
};

/**
 * One Agent configuration operation over the encrypted feature channel. When the machine may
 * have applied the change but its answer was lost, the operation is sent once more: its
 * `operationId` makes the machine return the first outcome instead of changing anything again.
 */
export async function requestSealedAgentConfig(
  args: SealedAgentConfigRequest
): Promise<AgentConfigControlResult> {
  let executing = false;
  const exchange = () =>
    runExchange({
      ...args,
      send: (params, expectedDevice) => {
        executing ||= params.action === 'execute';
        return args.send(params, expectedDevice);
      },
    });
  try {
    return await exchange();
  } catch (error) {
    if (!executing) throw error;
    return await exchange();
  }
}

async function runExchange(args: SealedAgentConfigRequest): Promise<AgentConfigControlResult> {
  const exchangeId = crypto.randomUUID();
  const send = async <A extends AgentConfigExchangeParams['action']>(
    params: Extract<AgentConfigExchangeParams, { action: A }>,
    expectedDevice?: string
  ) => {
    const { requesterDevice, response } = await args.send(params, expectedDevice);
    if (!response.ok) throw new Error(response.error);
    const result = AgentConfigRpcResultSchema.parse(response.result);
    if (
      result.action !== params.action ||
      !('exchangeId' in result) ||
      result.exchangeId !== exchangeId
    )
      throw new Error('The machine answered a different Agent request.');
    return { requesterDevice, result: result as Extract<AgentConfigRpcResult, { action: A }> };
  };
  const prepared = await send({ action: 'prepare', exchangeId });
  const scope = {
    workspaceId: args.workspaceId,
    machineId: args.machineId,
    requesterDevice: prepared.requesterDevice,
    exchangeId,
  };
  const recipient = await createRpcSecretRecipient(2);
  try {
    const executed = await send(
      {
        action: 'execute',
        exchangeId,
        operationEnvelope: AgentConfigSecretEnvelopeSchema.parse(
          await encryptRpcSecret(
            prepared.result.operationKey,
            JSON.stringify(args.operation),
            agentConfigExchangeContext('operation', scope),
            AgentConfigSecretEnvelopeSchema
          )
        ),
        responseKey: RpcSecretPublicKeyV2Schema.parse(recipient.publicKey),
      },
      prepared.requesterDevice
    );
    return AgentConfigControlResultSchema.parse(
      JSON.parse(
        await recipient.decrypt(
          executed.result.outcomeEnvelope,
          agentConfigExchangeContext('outcome', scope),
          AgentConfigSecretEnvelopeSchema
        )
      )
    );
  } finally {
    recipient.dispose();
  }
}
