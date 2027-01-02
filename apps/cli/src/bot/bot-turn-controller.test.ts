import type { SessionId } from '@lody/shared';
import { describe, expect, it } from 'vitest';
import { isDirectHumanBotTurnId } from './bot-runtime-service';
import {
  BOT_TURN_NUDGE_CAP,
  BOT_TURN_PLAIN_TEXT_NUDGE,
  BotTurnController,
  type BotToolOutcomeInput,
} from './bot-turn-controller';

const SESSION_ID = 'bot-session-1' as SessionId;
const TURN_ID = 'assistant:turn-1';

const jsonResult = (payload: unknown, isError = false): BotToolOutcomeInput => ({
  isError,
  content: [{ type: 'text', text: JSON.stringify(payload) }],
});

describe('BotTurnController (harness-agnostic turn gate and anti-silence guard)', () => {
  it('recognizes only successful authoritative Bot turn enders in the active turn', () => {
    const controller = new BotTurnController();

    // Blocking lody_bot_send_message ends the turn.
    controller.beginTurn(SESSION_ID, TURN_ID, { coordinator: true });
    controller.recordToolOutcome(
      SESSION_ID,
      TURN_ID,
      controller.captureInputEpoch(SESSION_ID, TURN_ID),
      'lody_bot_send_message',
      { markdown: 'Done', blockOnUser: true },
      jsonResult({ ok: true, botTurnEnd: 'blocking_message' })
    );
    expect(controller.evaluateYield(SESSION_ID, TURN_ID)).toEqual({ action: 'end' });

    // lody_bot_stop ends the turn.
    controller.beginTurn(SESSION_ID, TURN_ID, { coordinator: true });
    controller.recordToolOutcome(
      SESSION_ID,
      TURN_ID,
      controller.captureInputEpoch(SESSION_ID, TURN_ID),
      'lody_bot_stop',
      {},
      jsonResult({ ok: true, botTurnEnd: 'stop' })
    );
    expect(controller.evaluateYield(SESSION_ID, TURN_ID)).toEqual({ action: 'end' });

    // sleep=true ends the turn.
    controller.beginTurn(SESSION_ID, TURN_ID, { coordinator: true });
    controller.recordToolOutcome(
      SESSION_ID,
      TURN_ID,
      controller.captureInputEpoch(SESSION_ID, TURN_ID),
      'lody_bot_send_message',
      { markdown: 'Going to sleep', sleep: true },
      jsonResult({ ok: true, botTurnEnd: 'sleep' })
    );
    expect(controller.evaluateYield(SESSION_ID, TURN_ID)).toEqual({ action: 'end' });

    // lody_bot_question(action='ask') ends the turn; cancel does not.
    controller.beginTurn(SESSION_ID, TURN_ID, { coordinator: true });
    controller.recordToolOutcome(
      SESSION_ID,
      TURN_ID,
      controller.captureInputEpoch(SESSION_ID, TURN_ID),
      'lody_bot_question',
      { action: 'cancel' },
      jsonResult({ ok: true, botTurnEnd: 'blocking_message' })
    );
    expect(controller.evaluateYield(SESSION_ID, TURN_ID).action).toBe('nudge');

    controller.recordToolOutcome(
      SESSION_ID,
      TURN_ID,
      controller.captureInputEpoch(SESSION_ID, TURN_ID),
      'lody_bot_question',
      { action: 'ask' },
      jsonResult({ ok: true, botTurnEnd: 'blocking_message' })
    );
    expect(controller.evaluateYield(SESSION_ID, TURN_ID)).toEqual({ action: 'end' });

    // Non-authoritative tool spoofing botTurnEnd or reaction-only does NOT end the turn.
    controller.beginTurn(SESSION_ID, TURN_ID, { coordinator: true });
    controller.recordToolOutcome(
      SESSION_ID,
      TURN_ID,
      controller.captureInputEpoch(SESSION_ID, TURN_ID),
      'lody_bot_react',
      { emoji: '🫡' },
      jsonResult({ ok: true, botTurnEnd: 'stop' })
    );
    controller.recordToolOutcome(
      SESSION_ID,
      TURN_ID,
      controller.captureInputEpoch(SESSION_ID, TURN_ID),
      'other_tool',
      {},
      jsonResult({ ok: true, botTurnEnd: 'stop' })
    );
    expect(controller.evaluateYield(SESSION_ID, TURN_ID)).toEqual({
      action: 'nudge',
      reason: 'silent_plain_text',
      continuation: 1,
      message: BOT_TURN_PLAIN_TEXT_NUDGE,
    });
  });

  it('nudges silent plain-text turns twice and reports exhausted at the cap', () => {
    const controller = new BotTurnController();
    controller.beginTurn(SESSION_ID, TURN_ID, { coordinator: true });

    const first = controller.evaluateYield(SESSION_ID, TURN_ID);
    expect(first).toEqual({
      action: 'nudge',
      reason: 'silent_plain_text',
      continuation: 1,
      message: BOT_TURN_PLAIN_TEXT_NUDGE,
    });

    const second = controller.evaluateYield(SESSION_ID, TURN_ID);
    expect(second).toEqual({
      action: 'nudge',
      reason: 'silent_plain_text',
      continuation: 2,
      message: BOT_TURN_PLAIN_TEXT_NUDGE,
    });

    expect(controller.evaluateYield(SESSION_ID, TURN_ID)).toEqual({
      action: 'exhausted',
      continuations: BOT_TURN_NUDGE_CAP,
      pendingDispatchCount: 0,
    });
  });

  it('allows coordinator handoff after a successful non-blocking message, but not after a failed one or for non-coordinators', () => {
    const controller = new BotTurnController();

    // Coordinator + successful progress -> clean handoff.
    controller.beginTurn(SESSION_ID, TURN_ID, { coordinator: true });
    controller.recordToolOutcome(
      SESSION_ID,
      TURN_ID,
      controller.captureInputEpoch(SESSION_ID, TURN_ID),
      'lody_bot_send_message',
      { markdown: 'On it.', blockOnUser: false },
      jsonResult({ ok: true, botTurnProgress: true })
    );
    expect(controller.evaluateYield(SESSION_ID, TURN_ID)).toEqual({ action: 'end' });
    // Non-blocking progress does NOT arm turnEndGate.
    expect(controller.checkToolGate(SESSION_ID, TURN_ID, 'lody_session_create', {})).toEqual({
      allow: true,
    });

    // Non-coordinator still requires explicit ender.
    controller.beginTurn(SESSION_ID, TURN_ID, { coordinator: false });
    controller.recordToolOutcome(
      SESSION_ID,
      TURN_ID,
      controller.captureInputEpoch(SESSION_ID, TURN_ID),
      'lody_bot_send_message',
      { markdown: 'On it.', blockOnUser: false },
      jsonResult({ ok: true, botTurnProgress: true })
    );
    expect(controller.evaluateYield(SESSION_ID, TURN_ID).action).toBe('nudge');

    // Failed progress call does NOT allow handoff.
    controller.beginTurn(SESSION_ID, TURN_ID, { coordinator: true });
    controller.recordToolOutcome(
      SESSION_ID,
      TURN_ID,
      controller.captureInputEpoch(SESSION_ID, TURN_ID),
      'lody_bot_send_message',
      { markdown: 'On it.', blockOnUser: false },
      jsonResult({ ok: true, botTurnProgress: true }, true)
    );
    expect(controller.evaluateYield(SESSION_ID, TURN_ID).action).toBe('nudge');
  });

  it('blocks every further tool call (including repeated enders) after a blocking message or stop succeeds', () => {
    const controller = new BotTurnController();
    controller.beginTurn(SESSION_ID, TURN_ID, { coordinator: true });

    expect(controller.checkToolGate(SESSION_ID, TURN_ID, 'lody_session_list', {})).toEqual({
      allow: true,
    });

    // Failed ender must leave tools open for retry.
    controller.recordToolOutcome(
      SESSION_ID,
      TURN_ID,
      controller.captureInputEpoch(SESSION_ID, TURN_ID),
      'lody_bot_send_message',
      { markdown: 'Done', blockOnUser: true },
      jsonResult({ ok: false, error: 'transient' }, true)
    );
    expect(controller.checkToolGate(SESSION_ID, TURN_ID, 'lody_bot_send_message', {})).toEqual({
      allow: true,
    });

    // Successful blocking message locks ALL subsequent tools.
    controller.recordToolOutcome(
      SESSION_ID,
      TURN_ID,
      controller.captureInputEpoch(SESSION_ID, TURN_ID),
      'lody_bot_send_message',
      { markdown: 'Done', blockOnUser: true },
      jsonResult({ ok: true, botTurnEnd: 'blocking_message' })
    );
    for (const tool of ['lody_session_create', 'lody_bot_send_message', 'lody_bot_stop']) {
      const decision = controller.checkToolGate(SESSION_ID, TURN_ID, tool, {});
      expect(decision.allow).toBe(false);
      if (!decision.allow) {
        expect(decision.reason).toContain('turn already ended');
      }
    }

    // Stop also locks ALL subsequent tools.
    controller.beginTurn(SESSION_ID, TURN_ID, { coordinator: true });
    controller.recordToolOutcome(
      SESSION_ID,
      TURN_ID,
      controller.captureInputEpoch(SESSION_ID, TURN_ID),
      'lody_bot_stop',
      {},
      jsonResult({ ok: true, botTurnEnd: 'stop' })
    );
    expect(controller.checkToolGate(SESSION_ID, TURN_ID, 'lody_session_list', {}).allow).toBe(
      false
    );
  });

  it('reopens on fresh steer input, ignores yield nudges, and drops stale pre-steer enders', () => {
    const controller = new BotTurnController();
    controller.beginTurn(SESSION_ID, TURN_ID, { coordinator: true });

    const preSteerEpoch = controller.captureInputEpoch(SESSION_ID, TURN_ID);
    controller.recordToolOutcome(
      SESSION_ID,
      TURN_ID,
      preSteerEpoch,
      'lody_bot_send_message',
      { markdown: 'Done?', blockOnUser: true },
      jsonResult({ ok: true, botTurnEnd: 'blocking_message' })
    );
    expect(controller.checkToolGate(SESSION_ID, TURN_ID, 'lody_session_list', {}).allow).toBe(
      false
    );

    // Yield evaluation does NOT reopen the ended turn.
    expect(controller.evaluateYield(SESSION_ID, TURN_ID)).toEqual({ action: 'end' });
    expect(controller.checkToolGate(SESSION_ID, TURN_ID, 'lody_session_list', {}).allow).toBe(
      false
    );

    // Fresh steer input reopens the gate and resets progress/continuations.
    controller.onFreshInputAccepted(SESSION_ID, TURN_ID);
    expect(controller.checkToolGate(SESSION_ID, TURN_ID, 'lody_session_list', {})).toEqual({
      allow: true,
    });
    expect(controller.evaluateYield(SESSION_ID, TURN_ID).action).toBe('nudge');

    // A late-completing ender whose epoch predates the steer must NOT lock the post-steer turn.
    controller.recordToolOutcome(
      SESSION_ID,
      TURN_ID,
      preSteerEpoch,
      'lody_bot_send_message',
      { markdown: 'Stale reply', blockOnUser: true },
      jsonResult({ ok: true, botTurnEnd: 'blocking_message' })
    );
    expect(controller.checkToolGate(SESSION_ID, TURN_ID, 'lody_session_list', {})).toEqual({
      allow: true,
    });
  });

  it('enforces pending non-atomic ticket dispatch reservations without deadlocking past the nudge cap', () => {
    const controller = new BotTurnController();
    controller.beginTurn(SESSION_ID, TURN_ID, { coordinator: true });

    // Non-blocking ack + non-atomic ticket reservation (dispatchState: 'pending_child').
    controller.recordToolOutcome(
      SESSION_ID,
      TURN_ID,
      controller.captureInputEpoch(SESSION_ID, TURN_ID),
      'lody_bot_send_message',
      { markdown: 'On it.', blockOnUser: false },
      jsonResult({ ok: true, botTurnProgress: true })
    );
    controller.recordToolOutcome(
      SESSION_ID,
      TURN_ID,
      controller.captureInputEpoch(SESSION_ID, TURN_ID),
      'lody_bot_ticket',
      { action: 'dispatch', ticketId: 'tk-1' },
      jsonResult({
        ok: true,
        ticket: { id: 'tk-1', dispatchState: 'pending_child' },
        agentSpawn: { title: 'Fix Windows EBUSY', prompt: 'Fix scripted-acp cleanup' },
      })
    );

    // Premature stop or blocking message is blocked while reservation is pending.
    const stopGate = controller.checkToolGate(SESSION_ID, TURN_ID, 'lody_bot_stop', {});
    expect(stopGate.allow).toBe(false);
    if (!stopGate.allow) {
      expect(stopGate.reason).toContain('tk-1');
    }
    expect(
      controller.checkToolGate(SESSION_ID, TURN_ID, 'lody_bot_send_message', {
        markdown: 'Done',
        blockOnUser: true,
      }).allow
    ).toBe(false);

    // Yield nudges with reservation reminder, still bounded by BOT_TURN_NUDGE_CAP.
    const nudge1 = controller.evaluateYield(SESSION_ID, TURN_ID);
    expect(nudge1.action).toBe('nudge');
    if (nudge1.action === 'nudge') {
      expect(nudge1.reason).toBe('pending_ticket_dispatch');
      expect(nudge1.message).toContain('Fix Windows EBUSY');
    }
    expect(controller.evaluateYield(SESSION_ID, TURN_ID).action).toBe('nudge');
    expect(controller.evaluateYield(SESSION_ID, TURN_ID)).toEqual({
      action: 'exhausted',
      continuations: BOT_TURN_NUDGE_CAP,
      pendingDispatchCount: 1,
    });

    // Claiming or creating the matching child clears the reservation and unlocks stop/handoff.
    controller.beginTurn(SESSION_ID, TURN_ID, { coordinator: true });
    controller.recordToolOutcome(
      SESSION_ID,
      TURN_ID,
      controller.captureInputEpoch(SESSION_ID, TURN_ID),
      'lody_bot_send_message',
      { markdown: 'On it.', blockOnUser: false },
      jsonResult({ ok: true, botTurnProgress: true })
    );
    controller.recordToolOutcome(
      SESSION_ID,
      TURN_ID,
      controller.captureInputEpoch(SESSION_ID, TURN_ID),
      'lody_bot_ticket',
      { action: 'dispatch', ticketId: 'tk-2' },
      jsonResult({
        ok: true,
        ticket: { id: 'tk-2', dispatchState: 'pending_child' },
        agentSpawn: { title: 'Fix Windows EBUSY', prompt: 'Fix scripted-acp cleanup' },
      })
    );
    controller.recordToolOutcome(
      SESSION_ID,
      TURN_ID,
      controller.captureInputEpoch(SESSION_ID, TURN_ID),
      'lody_session_create',
      { title: 'Fix Windows EBUSY' },
      jsonResult({ ok: true, sessionId: 'child-1' })
    );
    expect(controller.checkToolGate(SESSION_ID, TURN_ID, 'lody_bot_stop', {})).toEqual({
      allow: true,
    });
    expect(controller.evaluateYield(SESSION_ID, TURN_ID)).toEqual({ action: 'end' });
  });

  it('classifies direct human Bot turns vs daemon wake and non-human turns', () => {
    expect(isDirectHumanBotTurnId('01529f64-67c8-4b98-86c2-b1b87d488b2b', 'human')).toBe(true);
    expect(isDirectHumanBotTurnId('01529f64-67c8-4b98-86c2-b1b87d488b2b', undefined)).toBe(true);
    expect(isDirectHumanBotTurnId('01529f64-67c8-4b98-86c2-b1b87d488b2b', 'agent')).toBe(false);
    expect(isDirectHumanBotTurnId('01529f64-67c8-4b98-86c2-b1b87d488b2b', 'external')).toBe(false);
    expect(isDirectHumanBotTurnId('01529f64-67c8-4b98-86c2-b1b87d488b2b', 'system')).toBe(false);
    expect(isDirectHumanBotTurnId('botWatchdog:abc', 'human')).toBe(false);
    expect(isDirectHumanBotTurnId('botInboxResolve:card-1', 'human')).toBe(false);
    expect(isDirectHumanBotTurnId('botQuestionAnswer:q-1', 'human')).toBe(false);
    expect(isDirectHumanBotTurnId('operation-batch:batch-1', undefined)).toBe(false);
    expect(isDirectHumanBotTurnId(undefined, 'human')).toBe(false);
  });
});
