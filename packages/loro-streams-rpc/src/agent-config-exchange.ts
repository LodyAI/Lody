import {
  AgentConfigControlOperationSchema,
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
import { createRpcSecretRecipient, encryptRpcSecret, type RpcSecretRecipient } from './rpc-secret';

type SealedAgentConfigRequest = {
  workspaceId: string;
  machineId: string;
  operation: AgentConfigControlOperation;
  /** Signs and sends one request; `expectedDevice` pins both requests to one device. */
  send(
    params: AgentConfigExchangeParams,
    expectedDevice?: string
  ): Promise<{
    requesterDevice: string;
    response: { ok: true; result: unknown } | { ok: false; error: string };
  }>;
};

/**
 * One Agent configuration operation over a channel that others can read. When the machine may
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

const EXCHANGE_LIFETIME_MS = 60_000;
const MAX_OPEN_EXCHANGES = 32;

/**
 * The machine's side of `requestSealedAgentConfig`. Callers authorize every request first.
 * `isCurrent` is asked last, with no await before the change, so a revocation received meanwhile
 * wins. Errors may quote the opened operation, which can hold a key: never log or return them.
 */
export class AgentConfigExchanges {
  private readonly open = new Map<
    string,
    { requesterDevice: string; recipient: RpcSecretRecipient; expiresAt: number }
  >();
  private closed = false;

  constructor(
    private readonly options: {
      readonly workspaceId: string;
      readonly machineId: string;
      readonly now: () => number;
      readonly control: (
        operation: AgentConfigControlOperation
      ) => AgentConfigControlResult | Promise<AgentConfigControlResult>;
    }
  ) {}

  async handle(
    params: AgentConfigExchangeParams,
    request: { readonly requesterDevice: string; readonly isCurrent: () => boolean }
  ): Promise<AgentConfigRpcResult> {
    this.expire();
    const { exchangeId } = params;
    const { requesterDevice } = request;
    if (params.action === 'prepare') {
      if (this.open.size >= MAX_OPEN_EXCHANGES) throw new Error('Too many open Agent requests');
      const recipient = await createRpcSecretRecipient(2);
      if (this.closed || this.open.has(exchangeId)) {
        recipient.dispose();
        throw new Error('This Agent request cannot be opened');
      }
      const expiresAt = this.options.now() + EXCHANGE_LIFETIME_MS;
      this.open.set(exchangeId, { requesterDevice, recipient, expiresAt });
      return {
        type: 'machine/agent-config',
        action: 'prepare',
        exchangeId,
        operationKey: RpcSecretPublicKeyV2Schema.parse(recipient.publicKey),
      };
    }
    const exchange = this.open.get(exchangeId);
    if (!exchange || exchange.requesterDevice !== requesterDevice)
      throw new Error('This Agent request is not open');
    this.open.delete(exchangeId);
    const scope = {
      workspaceId: this.options.workspaceId,
      machineId: this.options.machineId,
      requesterDevice,
      exchangeId,
    };
    let operation: AgentConfigControlOperation;
    try {
      operation = AgentConfigControlOperationSchema.parse(
        JSON.parse(
          await exchange.recipient.decrypt(
            params.operationEnvelope,
            agentConfigExchangeContext('operation', scope),
            AgentConfigSecretEnvelopeSchema
          )
        )
      );
    } finally {
      exchange.recipient.dispose();
    }
    if (this.closed || !request.isCurrent()) throw new Error('This device may no longer do this');
    const outcome = await this.options.control(operation);
    return {
      type: 'machine/agent-config',
      action: 'execute',
      exchangeId,
      outcomeEnvelope: AgentConfigSecretEnvelopeSchema.parse(
        await encryptRpcSecret(
          params.responseKey,
          JSON.stringify(outcome),
          agentConfigExchangeContext('outcome', scope),
          AgentConfigSecretEnvelopeSchema
        )
      ),
    };
  }

  close(): void {
    this.closed = true;
    for (const { recipient } of this.open.values()) recipient.dispose();
    this.open.clear();
  }

  private expire(): void {
    const now = this.options.now();
    for (const [id, { recipient, expiresAt }] of this.open)
      if (expiresAt <= now) {
        recipient.dispose();
        this.open.delete(id);
      }
  }
}
