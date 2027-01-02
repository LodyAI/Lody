import { z } from 'zod';
import { ACPTurnConfigSchema } from './message-schemas';
import { sha256Hex } from './incremental-sha256';
import {
  readQueueReply,
  queueFingerprintPayload,
  queueCommands,
  queueIdentifier as id,
  queueScopeId as scopeId,
  SessionQueueOperationResponseSchema,
} from './session-input-delivery';

export {
  SessionQueueOperationResponseSchema,
  QueueRevisionIdSchema,
  SessionQueueReceiptSchema,
  type SessionQueueReceipt,
} from './session-input-delivery';

/** Plaintext owner RPC v1. The host derives the workspace and the decision time. */
const queueInput = z
  .object({
    task: z.string(),
    userName: z.string().optional(),
    acpSessionConfig: ACPTurnConfigSchema.omit({ replyTo: true })
      .partial()
      .extend({
        prompt: z.string(),
        taskToolsEnabled: z.boolean().optional(),
        chainDepth: z.literal(0).optional(),
      })
      .strict()
      .refine((config) => {
        const blocks = config.inputBlocks ?? [];
        if (
          !config.prompt.trim() &&
          !blocks.some((block) => block.type === 'file' || block.type === 'image')
        )
          return false;
        return blocks.every((block) => {
          if (block.type === 'text') return true;
          if (block.type === 'image')
            return (
              !block.encryption &&
              !block.machineId &&
              !block.localImageId &&
              (block.transport === undefined || block.transport === 'r2') &&
              !!block.imageId.trim()
            );
          if (block.type === 'file')
            return (
              block.transport === 'r2' &&
              !block.encryption &&
              !block.machineId &&
              !block.sourcePath &&
              !!block.fileId.trim() &&
              !!block.fileName.trim() &&
              !!block.sha256.trim() &&
              !!block.mimeType.trim()
            );
          return false;
        });
      }),
  })
  .strict();
export const SessionQueueCommandSchema = z.discriminatedUnion('action', queueCommands(queueInput));

export const SessionQueueOperationSchema = z
  .object({
    sessionId: scopeId,
    machineId: scopeId,
    userId: scopeId,
    operationId: id.refine((op) => !op.startsWith('auto:') && !op.startsWith('pause:')),
    command: SessionQueueCommandSchema,
  })
  .strict()
  .refine(({ command, operationId }) =>
    command.action === 'dispatch'
      ? operationId === 'dispatch:' + command.inputId && command.expectedTurnId !== command.inputId
      : !operationId.startsWith('dispatch:')
  );
export type SessionQueueOperation = z.infer<typeof SessionQueueOperationSchema>;

export type SessionQueueOperationResponse = z.infer<typeof SessionQueueOperationResponseSchema>;

/** Hash the same typed wire tuple as the plaintext Session owner. */
export function sessionQueueFingerprint(
  workspaceId: string,
  backend: 'loro' | 'roost',
  operation: SessionQueueOperation
) {
  return sha256Hex(
    new TextEncoder().encode(queueFingerprintPayload(workspaceId, backend, operation))
  );
}

/** Neither an RPC envelope nor another revision is a receipt for this operation. */
export function matchedSessionQueueResponse(
  raw: unknown,
  workspaceId: string,
  backend: 'loro' | 'roost',
  operation: SessionQueueOperation
): SessionQueueOperationResponse | null {
  const { operationId, sessionId, command } = operation;
  if (command.action === 'dispatch' && command.historyBackend !== backend) return null;
  try {
    return readQueueReply(
      raw,
      sessionId,
      operationId,
      command,
      sessionQueueFingerprint(workspaceId, backend, operation)
    );
  } catch {
    return null;
  }
}
