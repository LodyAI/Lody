import {
  buildPendingUserHistoryEntry,
  buildSessionTurnInputConfig,
  isAgentIdentityDifferent,
  normalizeSessionInputBlocks,
  normalizeSessionTurnInputConfig,
  resolveResumableAcpSessionId,
  type SessionHistoryInput,
  type SessionMeta,
} from '@lody/shared';

/**
 * A Turn interrupted by a process end is not replayed. After the next start its
 * Session receives one new input whose whole text is `continue`, the message users
 * otherwise send by hand. Spec: `specs/interrupted-turn-continuation.md`.
 */
export const INTERRUPTED_TURN_CONTINUATION_TEXT = 'continue';
/** Stable id prefix: an interrupted continuation is recognized and never continued again. */
export const INTERRUPTED_TURN_CONTINUATION_ID_PREFIX = 'lody-continue-';

export type InterruptedTurnContinuationPlan =
  | { kind: 'continue'; entry: SessionHistoryInput & { id: string } }
  | {
      kind: 'skip';
      reason:
        | 'continuation-interrupted'
        | 'session-unavailable'
        | 'session-archived'
        | 'session-stopped'
        | 'inbox-paused'
        | 'turn-settled'
        | 'automation-turn'
        | 'not-a-user-turn'
        | 'newer-input'
        | 'queued-input'
        | 'already-continued';
    };

const TERMINAL_USER_TURN_STATUSES = new Set(['canceled', 'handled', 'failed', 'delivery_unknown']);

/**
 * A process end (crash, kill or orderly restart during a running prompt) leaves the
 * input's dispatch claim, `processingUserMsgId`, in Session metadata; every other
 * ending clears it. Only the owning Machine continues its own interrupted Turns.
 */
export function isTurnInterruptedByProcessEnd(
  meta: Pick<SessionMeta, 'machineId' | 'processingUserMsgId'> | undefined,
  machineId: string,
  userTurnId: string
): boolean {
  return meta?.machineId === machineId && meta.processingUserMsgId === userTurnId;
}

export function isInterruptedTurnContinuationId(turnId: string): boolean {
  return turnId.startsWith(INTERRUPTED_TURN_CONTINUATION_ID_PREFIX);
}

export function interruptedTurnContinuationId(interruptedTurnId: string): string {
  return `${INTERRUPTED_TURN_CONTINUATION_ID_PREFIX}${interruptedTurnId}`;
}

/**
 * Decide whether an interrupted Turn's Session continues. The user wins: an archived
 * Session, a newer activated input or queued input means the user already moved on.
 * The continuation keeps the interrupted input's Agent configuration, never its text.
 */
export function planInterruptedTurnContinuation(args: {
  interruptedTurnId: string;
  interruptedTurn:
    | { role: string; status?: string; userId?: string; inputConfig?: unknown }
    | undefined;
  meta: SessionMeta | undefined;
  queuedInputCount: number;
  continuationExists: boolean;
  collaborationStopped?: boolean;
  inboxPaused?: boolean;
  inputCanceled?: boolean;
  timestamp: string;
}): InterruptedTurnContinuationPlan {
  const { interruptedTurnId, interruptedTurn, meta } = args;
  if (isInterruptedTurnContinuationId(interruptedTurnId))
    return { kind: 'skip', reason: 'continuation-interrupted' };
  if (!meta) return { kind: 'skip', reason: 'session-unavailable' };
  if (meta.isArchived === true) return { kind: 'skip', reason: 'session-archived' };
  if (meta.collaborationStopped === true || args.collaborationStopped === true)
    return { kind: 'skip', reason: 'session-stopped' };
  if (args.inboxPaused === true) return { kind: 'skip', reason: 'inbox-paused' };
  if (args.continuationExists) return { kind: 'skip', reason: 'already-continued' };
  if (meta.latestUserMsgId !== undefined && meta.latestUserMsgId !== interruptedTurnId)
    return { kind: 'skip', reason: 'newer-input' };
  if (args.queuedInputCount > 0) return { kind: 'skip', reason: 'queued-input' };
  if (
    args.inputCanceled === true ||
    (typeof interruptedTurn?.status === 'string' &&
      TERMINAL_USER_TURN_STATUSES.has(interruptedTurn.status))
  ) {
    return { kind: 'skip', reason: 'turn-settled' };
  }
  const hasRawAutomation =
    typeof interruptedTurn?.inputConfig === 'object' &&
    interruptedTurn.inputConfig !== null &&
    '_lodyAutomation' in interruptedTurn.inputConfig &&
    (interruptedTurn.inputConfig as { _lodyAutomation?: unknown })._lodyAutomation !== undefined;
  const config = normalizeSessionTurnInputConfig(interruptedTurn?.inputConfig);
  if (hasRawAutomation || config?._lodyAutomation !== undefined)
    return { kind: 'skip', reason: 'automation-turn' };
  const cliType = config?.cliType ?? meta.cliType;
  const agentType = config?.agentType ?? meta.agentType;
  if (interruptedTurn?.role !== 'user' || !cliType || !agentType)
    return { kind: 'skip', reason: 'not-a-user-turn' };
  const isSwitchingAgent = isAgentIdentityDifferent({
    base: meta,
    candidate: {
      agentConfigId: config?.agentConfigId,
      cliType,
      agentType,
    },
  });
  const inputBlocks = normalizeSessionInputBlocks(undefined, INTERRUPTED_TURN_CONTINUATION_TEXT);
  const baseInputConfig = buildSessionTurnInputConfig({
    inputBlocks,
    prompt: INTERRUPTED_TURN_CONTINUATION_TEXT,
    ...(config?.agentConfigId ? { agentConfigId: config.agentConfigId } : {}),
    cliType,
    agentType,
    modeId: config?.modeId,
    modelId: config?.modelId,
    configOptionValues: config?.configOptionValues,
    memory: config?.memory,
    mcpServerIds: config?.mcpServerIds,
    agentRoleId: config?.agentRoleId,
    agentRoleRevision: config?.agentRoleRevision,
    agentRoleSnapshot: config?.agentRoleSnapshot,
    issuePRMentions: config?.issuePRMentions,
    replyTo: config?.replyTo,
    resume: isSwitchingAgent ? undefined : resolveResumableAcpSessionId(meta),
  });
  const pending = buildPendingUserHistoryEntry({
    userId: interruptedTurn.userId ?? meta.userId,
    inputBlocks,
    timestamp: args.timestamp,
    inputConfig: {
      ...baseInputConfig,
      ...(config?.chainDepth !== undefined ? { chainDepth: config.chainDepth } : {}),
    },
  });
  if (!pending) return { kind: 'skip', reason: 'not-a-user-turn' };
  return {
    kind: 'continue',
    entry: {
      ...pending,
      id: interruptedTurnContinuationId(interruptedTurnId),
      // Lody, not the human, sent this input.
      author: { v: 1, kind: 'system' },
    },
  };
}
