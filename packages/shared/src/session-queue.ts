import { z } from 'zod';
import { ACPTurnConfigSchema } from './message-schemas';
import { sha256Hex } from './incremental-sha256';
import {
  readQueueReply,
  queueFingerprintPayload,
  QueueRevisionIdSchema,
  SessionQueueReceiptSchema,
} from './session-input-delivery';

export {
  QueueRevisionIdSchema,
  SessionQueueReceiptSchema,
  type SessionQueueReceipt,
} from './session-input-delivery';

/** Plaintext owner RPC v1. The host derives the workspace and the decision time. */
const id = z.string().regex(/^[A-Za-z0-9._:-]{1,256}$/);
const scopeId = z.string().trim().min(1);
const revisionId = QueueRevisionIdSchema;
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
const locked = { revisionId, leaseId: id };
const targeted = { revisionId, expectedTurnId: id };

export const SessionQueueCommandSchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('dispatch'),
      inputId: id,
      historyBackend: z.enum(['loro', 'roost']),
      expectedTurnId: id.optional(),
      body: queueInput,
    })
    .strict(),
  z.object({ action: z.literal('enqueue'), inputId: id, body: queueInput }).strict(),
  z.object({ action: z.literal('resolveEnqueue'), inputId: id }).strict(),
  z.object({ action: z.literal('lock'), ...locked }).strict(),
  z.object({ action: z.literal('unlock'), ...locked }).strict(),
  z.object({ action: z.literal('save'), ...locked, body: queueInput }).strict(),
  z.object({ action: z.literal('remove'), revisionId, leaseId: id.optional() }).strict(),
  z
    .object({
      action: z.literal('reorder'),
      expected: z.array(revisionId),
      ordered: z.array(revisionId),
    })
    .strict(),
  z.object({ action: z.literal('send'), revisionId }).strict(),
  z.object({ action: z.literal('steer'), ...targeted }).strict(),
  z.object({ action: z.literal('interrupt'), ...targeted }).strict(),
]);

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

/** A receipt describes a durable decision. Applied Steer needs a separate outcome. */
export const SessionQueueOperationResponseSchema = z
  .object({
    type: z.literal('session/queue-operation_response'),
    sessionId: scopeId,
    receipt: SessionQueueReceiptSchema,
  })
  .strict();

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
  const response = SessionQueueOperationResponseSchema.safeParse(raw);
  if (!response.success) return null;
  try {
    readQueueReply(
      response.data,
      sessionId,
      operationId,
      command,
      sessionQueueFingerprint(workspaceId, backend, operation)
    );
    return response.data;
  } catch {
    return null;
  }
}
