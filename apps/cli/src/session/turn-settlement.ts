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
export type TurnSettlement = InputSettlement & Pick<InboxTurnDecision, 'assistantId' | 'endedAt'>;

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

export type DispatchAuthority = 'claimed' | 'activated' | { beforeStart: string | undefined };
type DispatchPointers = Pick<
  SessionMeta,
  'processingUserMsgId' | 'lastHandledUserMsgId' | 'latestUserMsgId'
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
    if (authority === 'claimed') return;
    if (
      authority === 'activated'
        ? current?.latestUserMsgId !== inputId
        : current?.lastHandledUserMsgId !== authority.beforeStart
    )
      return;
  }
  return {
    ...(claimed ? { processingUserMsgId: undefined } : {}),
    lastHandledUserMsgId: inputId,
    ...(status === 'failed' ? { lastFailedUserMsgId: inputId } : {}),
  };
}
