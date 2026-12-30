import { z } from 'zod/v4';

// Read-only view shared by the desktop and the standalone mobile WebViews.
// Lookup stays per-input even on sessions with long histories.
export interface SessionInputDocument {
  getMap(name: string): { get(key: string): unknown };
  getList(name: string): { toJSON(): unknown };
}

const id = z.string().regex(/^[A-Za-z0-9._:-]{1,256}$/);
const scopeId = z.string().trim().min(1);
export { id as queueIdentifier, scopeId as queueScopeId };
const digest = z.string().regex(/^[0-9a-f]{64}$/);
export const QueueRevisionIdSchema = z.string().regex(/^qr1:[0-9a-f]{64}$/);
const revisionId = QueueRevisionIdSchema;
const locked = { revisionId, leaseId: id };
const targeted = { revisionId, expectedTurnId: id };

// The desktop validates ACP payloads. Standalone WebViews keep that part opaque.
export function queueCommands<T extends z.ZodType>(body: T) {
  return [
    z
      .object({
        action: z.literal('dispatch'),
        inputId: id,
        historyBackend: z.enum(['loro', 'roost']),
        expectedTurnId: id.optional(),
        body,
      })
      .strict(),
    z.object({ action: z.literal('enqueue'), inputId: id, body }).strict(),
    z.object({ action: z.literal('resolveEnqueue'), inputId: id }).strict(),
    z.object({ action: z.literal('lock'), ...locked }).strict(),
    z.object({ action: z.literal('unlock'), ...locked }).strict(),
    z.object({ action: z.literal('save'), ...locked, body }).strict(),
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
  ] as const;
}

export function queueDestinationId(inputId: string, paused: boolean) {
  return paused ? 'queue-resend:' + inputId : inputId;
}

function isSteer(receipt: { action: string; expectedTurnId?: string }) {
  return receipt.action === 'steer' || (receipt.action === 'dispatch' && !!receipt.expectedTurnId);
}

export const SessionQueueReceiptSchema = z
  .object({
    operationId: id,
    action: z.enum([
      'dispatch',
      'enqueue',
      'resolveEnqueue',
      'lock',
      'unlock',
      'save',
      'remove',
      'reorder',
      'send',
      'steer',
      'interrupt',
      'automatic',
      'pause',
    ]),
    state: z.enum([
      'accepted',
      'rejected',
      'claimed',
      'history_accepted',
      'request_published',
      'queue_consumed',
    ]),
    fingerprint: digest,
    sourceFingerprint: digest.optional(),
    sourceRevisionId: revisionId.optional(),
    inputId: id.optional(),
    revisionId: revisionId.optional(),
    destinationId: id.optional(),
    expectedTurnId: id.optional(),
    outcome: z.string().min(1).optional(),
    delivery: z
      .object({
        phase: z.enum(['ready', 'submitting', 'steering', 'applied', 'unknown', 'preserved']),
        historyFingerprint: digest,
        executionId: id.optional(),
        generation: z.number().int().nonnegative().optional(),
        terminal: z.enum(['handled', 'failed', 'canceled']).optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .refine((receipt) => {
    const d = receipt.delivery;
    const dispatch = receipt.action === 'dispatch';
    const steer = isSteer(receipt);
    if ((receipt.state === 'queue_consumed') !== !!d) return false;
    if (d) {
      if (
        (d.terminal && !['ready', 'submitting', 'applied'].includes(d.phase)) ||
        (d.phase === 'ready' && d.terminal === 'handled') ||
        (d.generation !== undefined && !d.executionId)
      )
        return false;
      // A provider generation belongs to the originally targeted run.
      // An ordinary follow-up instead starts the destination's own run.
      if (d.executionId) {
        if (d.generation !== undefined) {
          if (
            !steer ||
            !receipt.expectedTurnId ||
            (d.executionId !== receipt.expectedTurnId &&
              d.executionId !== 'assistant-' + receipt.expectedTurnId) ||
            d.phase === 'submitting'
          )
            return false;
        } else if (
          d.executionId !== 'assistant-' + receipt.destinationId ||
          !['submitting', 'unknown'].includes(d.phase)
        )
          return false;
      }
      if (
        d.phase === 'applied' &&
        (!steer || receipt.outcome !== 'applied' || !d.executionId || d.generation === undefined)
      )
        return false;
      if (d.phase === 'steering' && (!steer || receipt.outcome !== 'submitting')) return false;
      if (
        d.phase === 'unknown' &&
        (!d.executionId ||
          (d.generation !== undefined
            ? !steer || receipt.outcome !== 'delivery-unknown'
            : receipt.outcome !== (steer ? 'not-applied' : undefined)))
      )
        return false;
      if (d.phase === 'preserved' && (!steer || receipt.outcome !== 'preserved')) return false;
      if (d.phase === 'ready' || d.phase === 'submitting') {
        if (
          (d.phase === 'submitting') !== !!d.executionId ||
          receipt.outcome !== (steer ? 'not-applied' : undefined)
        )
          return false;
      }
    }
    if (receipt.state === 'rejected') return !!receipt.outcome;
    if (
      dispatch &&
      (!receipt.inputId ||
        receipt.destinationId !== receipt.inputId ||
        receipt.operationId !== 'dispatch:' + receipt.inputId ||
        receipt.revisionId !== 'qr1:' + receipt.fingerprint)
    )
      return false;
    if (receipt.state === 'accepted') {
      if (['dispatch', 'send', 'steer', 'interrupt', 'automatic'].includes(receipt.action))
        return false;
      if (receipt.action === 'reorder') return true;
      if (receipt.action === 'resolveEnqueue')
        return !!receipt.inputId && ['recorded', 'not_saved'].includes(receipt.outcome ?? '');
      if (!receipt.inputId || !receipt.revisionId) return false;
      if (receipt.action === 'save')
        return (
          !!receipt.sourceRevisionId &&
          !!receipt.sourceFingerprint &&
          (receipt.revisionId === receipt.sourceRevisionId ||
            receipt.revisionId === 'qr1:' + receipt.fingerprint)
        );
      if (receipt.action === 'enqueue' || receipt.action === 'pause')
        return !!receipt.sourceFingerprint && receipt.revisionId === 'qr1:' + receipt.fingerprint;
      return receipt.action !== 'remove' || !!receipt.sourceFingerprint;
    }
    return (
      ['dispatch', 'send', 'steer', 'interrupt', 'automatic'].includes(receipt.action) &&
      !!receipt.inputId &&
      !!receipt.revisionId &&
      !!receipt.destinationId &&
      !!receipt.sourceFingerprint &&
      (dispatch || ['steer', 'interrupt'].includes(receipt.action) === !!receipt.expectedTurnId) &&
      (!receipt.outcome || (steer && receipt.state === 'queue_consumed'))
    );
  });
export type SessionQueueReceipt = z.infer<typeof SessionQueueReceiptSchema>;

// Never decode a malformed host revision as a mutable legacy queue item.
const rowSchema = z.object({
  sessionId: scopeId,
  workspaceId: scopeId,
  machineId: scopeId,
  inputId: id,
  revisionId,
  userId: scopeId,
  timestamp: z.string(),
  paused: z.boolean(),
  lease: z.object({ id, startedAt: z.number() }).optional(),
  claim: id.optional(),
  body: z.object({
    task: z.string(),
    userName: z.string().optional(),
    acpSessionConfig: z.record(z.string(), z.unknown()),
  }),
});

export const hostRevision = (value: unknown): value is string =>
  typeof value === 'string' && value.startsWith('qr1:');

export function hasHostOffer(doc: SessionInputDocument, inputId: string) {
  return (
    doc.getMap('inputQueueOffers').get(inputId) !== undefined ||
    doc.getMap('inputQueueHeads').get(inputId) !== undefined
  );
}

// The latest row may already hold an edit. Only the original enqueue
// receipt says which revision this phone offered before losing the reply.
export function enqueueRevision(doc: SessionInputDocument, inputId: string) {
  const op = 'enqueue:' + inputId;
  const proof = SessionQueueReceiptSchema.safeParse(doc.getMap('inputQueueReceipts').get(op));
  if (!proof.success) return;
  const r = proof.data;
  if (
    r.operationId === op &&
    r.action === 'enqueue' &&
    r.inputId === inputId &&
    r.state === 'accepted'
  )
    return r.revisionId;
  return undefined;
}

export function hostQueue(doc: SessionInputDocument) {
  return (doc.getList('inputQueue').toJSON() as unknown[]).flatMap((value) => {
    const parsed = rowSchema.safeParse(value);
    if (!parsed.success) return [];
    const row = parsed.data;
    if (row.claim === 'dispatch:' + row.inputId) return [];
    return [
      {
        ...row.body,
        sessionId: row.sessionId,
        workspaceId: row.workspaceId,
        $cid: row.revisionId,
        $queueRevision: row.revisionId.slice(4),
        userTurnId: row.inputId,
        userId: row.userId,
        machineId: row.machineId,
        timestamp: row.timestamp,
        paused: row.paused,
        isEditing: !!row.lease,
        editingStartedAt: row.lease?.startedAt,
        claim: row.claim,
      },
    ];
  });
}

export function deliveryResult(r: SessionQueueReceipt): {
  state:
    | 'settled'
    | 'steer_unknown'
    | 'delivery_unknown'
    | 'accepted'
    | 'steer_applied'
    | 'steer_waiting'
    | 'steer_rejected'
    | 'steer_confirming';
} {
  if (r.delivery?.terminal) return { state: 'settled' };
  const steer = isSteer(r);
  if (r.delivery?.phase === 'unknown')
    // A refused Steer can have its own ordinary execution. An interrupted
    // follow-up supersedes "waiting" without changing the Steer verdict.
    return {
      state: r.delivery.generation !== undefined ? 'steer_unknown' : 'delivery_unknown',
    };
  if (!steer) return { state: 'accepted' };
  if (r.outcome === 'applied') return { state: 'steer_applied' };
  if (r.outcome === 'not-applied') return { state: 'steer_waiting' };
  if (r.outcome === 'preserved') return { state: 'steer_rejected' };
  if (r.outcome === 'delivery-unknown') return { state: 'steer_unknown' };
  return { state: 'steer_confirming' };
}

// Only a matched chain (user row -> claim -> head -> owner result)
// supplies delivery evidence. A stale page or a reply cannot synthesize it.
export function consumedReceipt(doc: SessionInputDocument, inputId: string, revisionId: string) {
  if (!QueueRevisionIdSchema.safeParse(revisionId).success) return;
  const op = doc.getMap('inputQueueClaims').get(revisionId);
  if (typeof op !== 'string') return;
  const proof = SessionQueueReceiptSchema.safeParse(doc.getMap('inputQueueReceipts').get(op));
  if (!proof.success) return;
  const r = proof.data;
  if (
    !r.delivery ||
    !r.inputId ||
    r.operationId !== op ||
    r.destinationId !== inputId ||
    r.revisionId !== revisionId ||
    doc.getMap('inputQueueHeads').get(r.inputId) !== op
  )
    return;
  return r;
}

export function inputEvidence(doc: SessionInputDocument, inputId: string, revisionId: string) {
  const r = consumedReceipt(doc, inputId, revisionId);
  if (!r?.delivery) return;
  const inputResult = deliveryResult(r).state;
  const status =
    r.delivery.terminal ?? (r.delivery.phase === 'unknown' ? 'delivery_unknown' : undefined);
  const guide = isSteer(r);
  const delivery =
    !guide || r.delivery.terminal
      ? undefined
      : r.delivery.phase === 'applied'
        ? 'accepted'
        : r.delivery.phase === 'unknown'
          ? 'unknown'
          : r.delivery.phase === 'preserved'
            ? 'rejected'
            : r.outcome === 'not-applied'
              ? 'waiting'
              : 'confirming';
  return {
    inputRevision: revisionId,
    inputResult,
    delivery,
    ...(status ? { status } : {}),
    ...(guide ? { inputTarget: r.expectedTurnId } : {}),
    delivered: r.delivery.phase === 'applied' || !!r.delivery.terminal,
  };
}

/** Match the owner's serialized queue command. Rust serializes a missing remove lease as null. */
export function queueFingerprintPayload(
  workspaceId: string,
  backend: 'loro' | 'roost',
  operation: { command: { action: string; leaseId?: string | null } }
): string {
  const wire =
    operation.command.action === 'remove' && operation.command.leaseId === undefined
      ? { ...operation, command: { ...operation.command, leaseId: null } }
      : operation;
  return canonicalJson([workspaceId, backend === 'roost', wire]);
}

/** A receipt describes a durable decision. Applied Steer needs a separate outcome. */
export const SessionQueueOperationResponseSchema = z
  .object({
    type: z.literal('session/queue-operation_response'),
    sessionId: scopeId,
    receipt: SessionQueueReceiptSchema,
  })
  .strict();

export function readQueueReply(
  value: unknown,
  sessionId: string,
  operationId: string,
  command: {
    action: SessionQueueReceipt['action'];
    revisionId?: string;
    expectedTurnId?: string;
    inputId?: string;
  },
  fingerprint: string
) {
  const parsed = SessionQueueOperationResponseSchema.safeParse(value);
  if (!parsed.success || parsed.data.sessionId !== sessionId) throw new Error('queue_unconfirmed');
  const { receipt } = parsed.data;
  if (
    receipt.operationId !== operationId ||
    receipt.action !== command.action ||
    receipt.fingerprint !== fingerprint
  )
    throw new Error('queue_unconfirmed');
  if (receipt.state === 'rejected') return parsed.data;
  if (
    (command.action === 'resolveEnqueue' &&
      (receipt.inputId !== command.inputId || receipt.state !== 'accepted')) ||
    ((command.action === 'enqueue' || command.action === 'dispatch') &&
      (receipt.inputId !== command.inputId || !receipt.revisionId)) ||
    (command.action === 'save' && receipt.sourceRevisionId !== command.revisionId) ||
    ('revisionId' in command &&
      command.action !== 'save' &&
      receipt.revisionId !== command.revisionId) ||
    ((command.action === 'dispatch' || 'expectedTurnId' in command) &&
      receipt.expectedTurnId !== command.expectedTurnId)
  )
    throw new Error('queue_unconfirmed');
  return parsed.data;
}

// The Rust owner orders UTF-8 keys lexicographically (Unicode scalar order).
// JS compares UTF-16 units and reorders integer-like keys on JSON.stringify
// even when inserted into an object in sorted order. Write the members directly.
function compareWireKeys(left: string, right: string): number {
  const length = Math.min(left.length, right.length);
  for (let i = 0; i < length; i++) {
    const order = left.codePointAt(i)! - right.codePointAt(i)!;
    if (order !== 0) return order;
  }
  return left.length - right.length;
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return '[' + Array.from(value, canonicalJson).join(',') + ']';
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  const record = value as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of Object.keys(record).sort(compareWireKeys)) {
    if (record[key] !== undefined)
      parts.push(JSON.stringify(key) + ':' + canonicalJson(record[key]));
  }
  return '{' + parts.join(',') + '}';
}
