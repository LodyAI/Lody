import type { SessionId } from '@lody/shared';
import {
  BOT_QUESTION_TOOL_NAME,
  BOT_SEND_MESSAGE_TOOL_NAME,
  BOT_STOP_TOOL_NAME,
  BOT_TICKET_TOOL_NAME,
} from './bot-tools-policy';

/**
 * Maximum number of guard continuations in a single Bot turn before yielding
 * with an explicit warning. Mirrors DevinBot's `BOT_TURN_NUDGE_CAP`.
 */
export const BOT_TURN_NUDGE_CAP = 2;

export type BotTurnEndKind = 'blocking_message' | 'stop' | 'sleep';

export const BOT_TURN_PLAIN_TEXT_NUDGE =
  'Plain text is not visible to the user. To end your turn, call lody_bot_send_message with blockOnUser=true if you have a reply, or call lody_bot_stop if there is nothing to tell the user.';

export const BOT_TURN_ENDED_BLOCK_REASON =
  'Your turn already ended: a blocking lody_bot_send_message, lody_bot_question, or lody_bot_stop succeeded earlier in this turn. ' +
  'Do not call more tools — end the response with plain text now. The platform delivers the ' +
  'end-of-turn when your text reply arrives; nothing further is required or permitted.';

/**
 * Hidden per-turn `<system_guidance>` appended to human messages on interactive
 * Bot conversations so the model always sees the turn contract right beside the
 * latest user input, regardless of conversation length or model size.
 */
export const BOT_HUMAN_TURN_GUIDANCE = [
  '<system_guidance>',
  'Acknowledge the human first with lody_bot_send_message(blockOnUser=false) before other tools when the request needs work. Delegate hands-on work to child conversations; do not do it yourself. After a non-atomic lody_bot_ticket(action="dispatch") reservation, immediately launch the reserved child with lody_session_create and claim it.',
  'After lody_bot_send_message(blockOnUser=false), if nothing remains to do this turn, call lody_bot_stop and emit no trailing text. A child result or a new human message will wake you. Do not repeat a still-working update.',
  '</system_guidance>',
].join('\n');

export interface BotTurnBeginOptions {
  /**
   * When true (default for Bot coordinator turns), a successful non-blocking
   * `lody_bot_send_message` (`botTurnProgress: true`) allows handing off the
   * turn once no pending ticket dispatch reservation remains.
   */
  readonly coordinator?: boolean;
}

export interface PendingTicketDispatch {
  readonly ticketId: string;
  readonly title: string;
  readonly prompt: string;
}

export type BotToolGateDecision =
  | { readonly allow: true }
  | { readonly allow: false; readonly reason: string };

export type BotYieldDecision =
  | { readonly action: 'end' }
  | {
      readonly action: 'nudge';
      readonly reason: 'silent_plain_text' | 'pending_ticket_dispatch';
      readonly continuation: number;
      readonly message: string;
    }
  | {
      readonly action: 'exhausted';
      readonly continuations: number;
      readonly pendingDispatchCount: number;
    };

export interface BotToolOutcomeInput {
  readonly isError?: boolean;
  readonly content?: ReadonlyArray<{ readonly type?: string; readonly text?: string }>;
}

interface BotTurnState {
  readonly turnId: string;
  readonly coordinator: boolean;
  /** Incremented whenever fresh user/steer input reopens the same turn. */
  inputEpoch: number;
  ended: boolean;
  endKind?: BotTurnEndKind;
  sentProgress: boolean;
  continuations: number;
  readonly pendingDispatches: Map<string, PendingTicketDispatch>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const parseJsonToolPayload = (result: BotToolOutcomeInput): Record<string, unknown> | undefined => {
  if (result.isError || !Array.isArray(result.content)) return undefined;
  for (const part of result.content) {
    if (part?.type !== 'text' || typeof part.text !== 'string') continue;
    try {
      const parsed: unknown = JSON.parse(part.text);
      if (isRecord(parsed)) return parsed;
    } catch {
      // Ignore non-JSON text fragments.
    }
  }
  return undefined;
};

const isTurnEnderCall = (toolName: string, args: unknown): boolean => {
  if (toolName === BOT_STOP_TOOL_NAME) return true;
  if (toolName === BOT_SEND_MESSAGE_TOOL_NAME && isRecord(args)) {
    return args.blockOnUser === true || args.sleep === true;
  }
  if (toolName === BOT_QUESTION_TOOL_NAME && isRecord(args)) {
    return args.action === 'ask';
  }
  return false;
};

const formatPendingDispatchReminder = (pending: PendingTicketDispatch): string =>
  `A ticket (${pending.ticketId}) reserved a child in this turn. Before ending the turn, call lody_session_create with title ${JSON.stringify(pending.title)} and prompt ${JSON.stringify(pending.prompt)}, then claim ticket ${pending.ticketId} with the created sessionId. Do not re-dispatch the ticket.`;

/**
 * Harness-agnostic per-turn controller for Bot conversations.
 *
 * Implements DevinBot's two complementary runtime invariants without coupling
 * to any specific ACP harness or plugin SDK:
 * 1. **Turn-end gate** (`checkToolGate`): once an authoritative turn-ender
 *    (`lody_bot_send_message(blockOnUser=true|sleep=true)`, `lody_bot_question(ask)`,
 *    or `lody_bot_stop`) succeeds in the current input epoch, every further tool
 *    call is refused so the model terminates cleanly in plain text without
 *    duplicate-message spam or runaway loops. Fresh steer input reopens the gate.
 * 2. **Anti-silence yield guard** (`evaluateYield`): when a prompt completes
 *    without an explicit ending (or coordinator progress handoff) — or with an
 *    unspawned ticket reservation — the execution loop nudges the model on the
 *    same live session up to `BOT_TURN_NUDGE_CAP` times before surfacing a
 *    visible warning.
 */
export class BotTurnController {
  private readonly turns = new Map<SessionId, BotTurnState>();

  beginTurn(sessionId: SessionId, turnId: string, options?: BotTurnBeginOptions): void {
    this.turns.set(sessionId, {
      turnId,
      coordinator: options?.coordinator ?? true,
      inputEpoch: 0,
      ended: false,
      sentProgress: false,
      continuations: 0,
      pendingDispatches: new Map(),
    });
  }

  clearTurn(sessionId: SessionId, turnId?: string): void {
    if (!turnId) {
      this.turns.delete(sessionId);
      return;
    }
    const existing = this.turns.get(sessionId);
    if (existing && existing.turnId === turnId) {
      this.turns.delete(sessionId);
    }
  }

  /**
   * Reopens the active turn when fresh external input (e.g. a user steer)
   * enters the running turn. Never call this for the guard's own yield nudges.
   */
  onFreshInputAccepted(sessionId: SessionId, turnId?: string): void {
    const state = this.getMatchingState(sessionId, turnId);
    if (!state) return;
    state.inputEpoch += 1;
    state.ended = false;
    state.endKind = undefined;
    state.sentProgress = false;
    state.continuations = 0;
    state.pendingDispatches.clear();
  }

  /**
   * Captures the turn's current input epoch before a tool executes so an ender
   * that started before a fresh steer cannot lock the post-steer input.
   */
  captureInputEpoch(sessionId: SessionId, turnId?: string): number | undefined {
    return this.getMatchingState(sessionId, turnId)?.inputEpoch;
  }

  /**
   * Deterministic tool-boundary gate checked before executing any daemon MCP
   * tool during an active Bot turn.
   */
  checkToolGate(
    sessionId: SessionId,
    turnId: string | undefined,
    toolName: string,
    args?: unknown
  ): BotToolGateDecision {
    const state = this.getMatchingState(sessionId, turnId);
    if (!state) return { allow: true };

    const pending = state.pendingDispatches.values().next().value;
    if (pending && isTurnEnderCall(toolName, args)) {
      return {
        allow: false,
        reason: formatPendingDispatchReminder(pending),
      };
    }

    if (state.ended) {
      return {
        allow: false,
        reason: BOT_TURN_ENDED_BLOCK_REASON,
      };
    }

    return { allow: true };
  }

  /**
   * Records the outcome of an executed MCP tool call against the captured input
   * epoch. Only authoritative Bot turn tools can arm `ended` or `sentProgress`;
   * failed calls and stale epochs are ignored.
   */
  recordToolOutcome(
    sessionId: SessionId,
    turnId: string | undefined,
    capturedEpoch: number | undefined,
    toolName: string,
    args: unknown,
    result: BotToolOutcomeInput
  ): void {
    const state = this.getMatchingState(sessionId, turnId);
    if (!state) return;
    if (capturedEpoch !== undefined && capturedEpoch !== state.inputEpoch) {
      return;
    }
    const payload = parseJsonToolPayload(result);
    if (!payload || payload.ok !== true) return;

    if (toolName === BOT_STOP_TOOL_NAME) {
      if (payload.botTurnEnd === 'stop') {
        state.ended = true;
        state.endKind = 'stop';
      }
      return;
    }

    if (toolName === BOT_SEND_MESSAGE_TOOL_NAME) {
      const marker = payload.botTurnEnd;
      if (marker === 'blocking_message' || marker === 'sleep') {
        state.ended = true;
        state.endKind = marker;
      } else if (payload.botTurnProgress === true) {
        state.sentProgress = true;
      }
      return;
    }

    if (toolName === BOT_QUESTION_TOOL_NAME) {
      if (isRecord(args) && args.action === 'ask' && payload.botTurnEnd === 'blocking_message') {
        state.ended = true;
        state.endKind = 'blocking_message';
      }
      return;
    }

    if (toolName === BOT_TICKET_TOOL_NAME && isRecord(args)) {
      if (args.action === 'dispatch') {
        const ticket = isRecord(payload.ticket) ? payload.ticket : undefined;
        const spawn = isRecord(payload.agentSpawn) ? payload.agentSpawn : undefined;
        const ticketId = typeof ticket?.id === 'string' ? ticket.id : undefined;
        const dispatchState =
          typeof ticket?.dispatchState === 'string' ? ticket.dispatchState : undefined;
        const title = typeof spawn?.title === 'string' ? spawn.title : undefined;
        const prompt = typeof spawn?.prompt === 'string' ? spawn.prompt : undefined;
        // Atomic dispatch already transitions the ticket to 'claimed' with a child sessionId.
        // Only non-atomic reservations left in 'pending_child' require a follow-up spawn.
        if (ticketId && dispatchState === 'pending_child' && title && prompt) {
          state.pendingDispatches.set(ticketId, { ticketId, title, prompt });
        }
      } else if (args.action === 'claim') {
        const ticket = isRecord(payload.ticket) ? payload.ticket : undefined;
        const ticketId =
          (typeof ticket?.id === 'string' ? ticket.id : undefined) ??
          (typeof args.ticketId === 'string' ? args.ticketId : undefined);
        if (ticketId) {
          state.pendingDispatches.delete(ticketId);
        }
      }
      return;
    }

    if (toolName === 'lody_session_create' && state.pendingDispatches.size > 0) {
      const requestedTitle =
        isRecord(args) && typeof args.title === 'string' ? args.title.trim() : undefined;
      if (requestedTitle) {
        for (const [ticketId, pending] of state.pendingDispatches) {
          if (pending.title.trim() === requestedTitle) {
            state.pendingDispatches.delete(ticketId);
            break;
          }
        }
      } else if (state.pendingDispatches.size === 1) {
        state.pendingDispatches.clear();
      }
    }
  }

  /**
   * Evaluates whether the active Bot turn may finish after a prompt returns
   * `end_turn`, or whether the harness-agnostic loop must nudge the model.
   */
  evaluateYield(sessionId: SessionId, turnId?: string): BotYieldDecision {
    const state = this.getMatchingState(sessionId, turnId);
    if (!state) return { action: 'end' };

    const pending = state.pendingDispatches.values().next().value;
    if (pending) {
      if (state.continuations < BOT_TURN_NUDGE_CAP) {
        state.continuations += 1;
        return {
          action: 'nudge',
          reason: 'pending_ticket_dispatch',
          continuation: state.continuations,
          message: formatPendingDispatchReminder(pending),
        };
      }
      return {
        action: 'exhausted',
        continuations: state.continuations,
        pendingDispatchCount: state.pendingDispatches.size,
      };
    }

    const handoff = !state.ended && state.coordinator && state.sentProgress;
    if (state.ended || handoff) {
      return { action: 'end' };
    }

    if (state.continuations < BOT_TURN_NUDGE_CAP) {
      state.continuations += 1;
      return {
        action: 'nudge',
        reason: 'silent_plain_text',
        continuation: state.continuations,
        message: BOT_TURN_PLAIN_TEXT_NUDGE,
      };
    }

    return {
      action: 'exhausted',
      continuations: state.continuations,
      pendingDispatchCount: 0,
    };
  }

  private getMatchingState(sessionId: SessionId, turnId?: string): BotTurnState | undefined {
    const state = this.turns.get(sessionId);
    if (!state) return undefined;
    if (turnId && state.turnId !== turnId) return undefined;
    return state;
  }
}
