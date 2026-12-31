import type { SessionHistoryInput, SessionMeta } from '@lody/shared';
import type { HistoryAction } from '@lody/shared/session-data';
import type { InboxTurnDecision } from '@/orchestration/inbox/model';

export type TerminalInputStatus = InboxTurnDecision['status'];

// Ambiguous delivery must also stop automatic dispatch. Retrying it is a user decision.
export function isTerminalInputStatus(
  status: SessionHistoryInput['status']
): status is TerminalInputStatus {
  return (
    status === 'handled' ||
    status === 'failed' ||
    status === 'canceled' ||
    status === 'delivery_unknown'
  );
}

export type InputSettlement = Pick<InboxTurnDecision, 'generation' | 'inputId' | 'status'> & {
  cancellationReason?: 'user_stop' | 'machine_update';
  deliveredSteer?: boolean;
};
export type TurnSettlement = InputSettlement &
  Pick<InboxTurnDecision, 'assistantId' | 'endedAt' | 'continuedBy'>;

export type InputSettlementResult =
  | 'settled'
  | 'missing-input'
  | 'superseded'
  | { retained: TerminalInputStatus };

// A terminal input can coexist with a missing or unfinished reply.
// Only the pair's identity and execution authority gate both writes.
export type TurnHistoryRepairResult =
  | 'pending'
  | 'superseded'
  | { input: Exclude<InputSettlementResult, 'superseded'>; replyPresent: boolean };

/**
 * Plan from the primary read inside the writer. A matching terminal input is
 * already complete, including its original cancellation reason. A different
 * verdict is evidence, not a missing entry or permission to overwrite the input.
 */
export function planInputSettlement(
  input: SessionHistoryInput | undefined,
  decision: InputSettlement
): { result: InputSettlementResult; action?: Extract<HistoryAction, { kind: 'user-status' }> } {
  if (!input) return { result: 'missing-input' };
  if (input.role !== 'user' || input.id !== decision.inputId) return { result: 'superseded' };
  if (isTerminalInputStatus(input.status))
    return { result: input.status === decision.status ? 'settled' : { retained: input.status } };
  return {
    result: 'settled',
    action: {
      kind: 'user-status',
      turnId: input.id,
      status: decision.status,
      ...(decision.deliveredSteer ? { deliveredSteer: true } : {}),
      ...(decision.status === 'canceled'
        ? { cancellationReason: decision.cancellationReason }
        : {}),
    },
  };
}

export type DispatchAuthority =
  | 'claimed'
  | 'activated'
  | { beforeStart: string | undefined }
  | { repair: string };
type DispatchPointers = Pick<
  SessionMeta,
  'processingUserMsgId' | 'lastHandledUserMsgId' | 'lastFailedUserMsgId' | 'latestUserMsgId'
>;

export function dispatchAuthority(
  meta: DispatchPointers | undefined,
  submitted: boolean
): DispatchAuthority {
  return submitted || meta?.processingUserMsgId !== undefined
    ? 'claimed'
    : { beforeStart: meta?.lastHandledUserMsgId };
}

export function hasOtherDispatchClaim(
  meta: DispatchPointers | undefined,
  inputId: string | undefined
): boolean {
  return meta?.processingUserMsgId !== undefined && meta.processingUserMsgId !== inputId;
}

/**
 * Repair and submitted prompts can only retire their own claim. A pre-start
 * refusal can precede a claim, provided nobody advanced during the write.
 * Without a live owner, orphan cleanup requires the original activation.
 * A newer activation alone does not transfer execution ownership.
 */
export function terminalDispatchPatch(
  current: DispatchPointers | undefined,
  inputId: string,
  status: TerminalInputStatus,
  authority: DispatchAuthority
): Partial<SessionMeta> | undefined {
  if (hasOtherDispatchClaim(current, inputId)) return;
  const claimed = current?.processingUserMsgId === inputId;
  if (!claimed) {
    // A missing primary may have released its claim with a provisional
    // verdict. Only the outstanding decision for that still-current result
    // can correct its failure mark. It cannot retire another claim or idle it.
    if (typeof authority === 'object' && 'repair' in authority) {
      if (
        current?.lastHandledUserMsgId !== inputId ||
        (current.lastFailedUserMsgId === inputId) === (status === 'failed')
      )
        return;
      return { lastFailedUserMsgId: status === 'failed' ? inputId : undefined };
    }
    if (authority === 'claimed') return;
    if (
      authority === 'activated'
        ? current?.latestUserMsgId !== inputId
        : current?.lastHandledUserMsgId !== authority.beforeStart
    )
      return;
  }
  // For a claimed handoff, only a verified successor within this
  // execution can supply the effective terminal result.
  const settledId =
    claimed && typeof authority === 'object' && 'repair' in authority ? authority.repair : inputId;
  return {
    ...(claimed ? { processingUserMsgId: undefined } : {}),
    lastHandledUserMsgId: settledId,
    ...(status === 'failed'
      ? { lastFailedUserMsgId: settledId }
      : current?.lastFailedUserMsgId === settledId
        ? { lastFailedUserMsgId: undefined }
        : {}),
  };
}

export type ObservedTurn = {
  decision: InboxTurnDecision;
  result: TurnHistoryRepairResult;
  status?: TerminalInputStatus;
};

/** Follow committed edges only while retiring this execution's claim. A
 * previous metadata write may have failed before moving it to the next
 * input. Once retired we can only correct the exact last handled input. */
export function pendingDispatchPatch(
  current: DispatchPointers | undefined,
  observed: ReadonlyMap<string, ObservedTurn>
): Partial<SessionMeta> | undefined {
  const inputId = current?.processingUserMsgId ?? current?.lastHandledUserMsgId;
  if (!inputId) return;
  let turn = observed.get(inputId);
  if (!turn?.status) return;
  if (current?.processingUserMsgId === inputId) {
    // SQLite returns bindings in insertion order. A single forward pass
    // cannot revisit a source, even if the control data is malformed.
    for (const next of observed.values()) {
      if (
        next.status &&
        next.decision.inputId === turn.decision.continuedBy &&
        next.decision.executionId === turn.decision.executionId &&
        next.decision.generation === turn.decision.generation
      )
        turn = next;
    }
  }
  if (!turn.status) return;
  return terminalDispatchPatch(current, inputId, turn.status, { repair: turn.decision.inputId });
}
