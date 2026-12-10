import {
  createRpcSecretRecipient,
  encryptRpcSecret,
  type RpcSecretRecipient,
} from '@lody/loro-streams-rpc';
import {
  AgentConfigControlOperationSchema,
  agentConfigExchangeContext,
  AgentConfigSecretEnvelopeSchema,
  RpcSecretPublicKeyV2Schema,
  type AgentConfigControlOperation,
  type AgentConfigControlResult,
  type AgentConfigExchangeParams,
  type AgentConfigRpcResult,
} from '@lody/shared';

const EXCHANGE_LIFETIME_MS = 60_000;
const MAX_OPEN_EXCHANGES = 32;

/** The machine's side of `requestSealedAgentConfig`. Callers authorize every request first. */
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
      readonly control: (operation: AgentConfigControlOperation) => AgentConfigControlResult;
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
    // No await between this check and the change: a revocation received meanwhile wins.
    if (this.closed || !request.isCurrent()) throw new Error('This device may no longer do this');
    const outcome = this.options.control(operation);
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
