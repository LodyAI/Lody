import { z } from 'zod';
import {
  PermissionOutcomeSchema,
  PermissionRequestInfoSchema,
  ToolCallMessageSchema,
} from './message-schemas';

const id = z.string().min(1).max(512);

/** A single execution-owned wait. ACP ids may repeat across processes and turns. */
export const PendingInteractionSchema = z
  .object({
    interactionId: z.string().uuid(),
    turnId: id,
    createdAt: z.number().int().nonnegative(),
    toolCall: ToolCallMessageSchema.omit({ rawOutput: true }).extend({
      permissionRequest: PermissionRequestInfoSchema.omit({ outcome: true }).extend({
        requestId: id,
      }),
    }),
  })
  .strict();
export type PendingInteraction = z.infer<typeof PendingInteractionSchema>;

export const InteractionReplySchema = z
  .object({
    interactionId: z.string().uuid(),
    turnId: id,
    requestId: id,
    responseId: z.string().uuid(),
    outcome: PermissionOutcomeSchema,
  })
  .strict();
export type InteractionReply = z.infer<typeof InteractionReplySchema>;

export const InteractionCommandSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list') }).strict(),
  z.object({ action: z.literal('respond'), reply: InteractionReplySchema }).strict(),
]);
export type InteractionCommand = z.infer<typeof InteractionCommandSchema>;

export const InteractionResultSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('session/list-interactions_response'),
      sessionId: id,
      pending: z.array(PendingInteractionSchema),
    })
    .strict(),
  z
    .object({
      type: z.literal('session/respond-interaction_response'),
      sessionId: id,
      responseId: z.string().uuid(),
      disposition: z.enum(['accepted', 'stale', 'rejected']),
    })
    .strict(),
]);
export type InteractionResult = z.infer<typeof InteractionResultSchema>;
