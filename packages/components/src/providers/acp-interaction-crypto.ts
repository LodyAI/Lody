import { createRpcSecretRecipient, encryptRpcSecret } from '@lody/loro-streams-rpc';
import { RpcSecretEnvelopeV2Schema, RpcSecretPublicKeyV2Schema } from '@lody/shared';
import {
  e2eeAcpInteractionInputContext,
  e2eeAcpInteractionResponseContext,
} from '@lody/shared/e2ee-rpc';

/** Memory-only response key and target-key input sealing for one interaction.
 * Encrypted workspaces use `rpc-secret` v2 only; v1 keys and envelopes are refused. */
export async function createAcpInteractionCrypto() {
  const recipient = await createRpcSecretRecipient(2);
  return {
    responseRecipient: {
      publicKey: recipient.publicKey,
      async open(args: {
        workspaceId: string;
        machineId: string;
        requesterDevice: string;
        interactionRequestId: string;
        requestId: string;
        envelope: unknown;
      }): Promise<unknown> {
        const plaintext = await recipient.decrypt(
          RpcSecretEnvelopeV2Schema.parse(args.envelope),
          e2eeAcpInteractionResponseContext(args)
        );
        return JSON.parse(plaintext) as unknown;
      },
    },
    async sealInput(args: {
      workspaceId: string;
      machineId: string;
      requesterDevice: string;
      interactionRequestId: string;
      interactionId: string;
      publicKey: unknown;
      input: unknown;
    }) {
      const plaintext = JSON.stringify(args.input);
      if (plaintext === undefined) throw new Error('Invalid ACP interaction input');
      return encryptRpcSecret(
        RpcSecretPublicKeyV2Schema.parse(args.publicKey),
        plaintext,
        e2eeAcpInteractionInputContext(args)
      );
    },
    /** Zeroes the response key's seed once the interaction has settled. */
    dispose: () => recipient.dispose(),
  };
}
