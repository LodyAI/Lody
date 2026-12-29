import { expect, it } from 'vitest';
import type { SessionTurn } from '@lody/shared/session-data';
import {
  isQuietBotWatchdogReply,
  resolveEffectiveTurnAudience,
  turnNotificationAudience,
} from '../src/lib/notifications/turn-notification-audience';

it('keeps visible Bot output and inconclusive history eligible for watchdog alerts', () => {
  const turn: SessionTurn = {
    id: 'assistant:wake',
    role: 'assistant',
    timestamp: '2026-10-23T00:00:00.000Z',
    finished: true,
    items: [
      { type: 'tool_call', title: 'Check status' },
      { type: 'bot_status', status: 'Checking' },
      { type: 'text', text: 'Recovered' },
    ],
  };
  expect(isQuietBotWatchdogReply({ state: 'ready', turn })).toBe(true);
  const message = { type: 'bot_message', id: 'bubble', body: '' };
  for (const item of [
    { ...message, card: { title: 'Decision' } },
    { ...message, images: [{ imageId: 'image' }] },
    { ...message, files: [{ fileId: 'file' }] },
    { type: 'system_notice', name: 'chat_failed' },
  ]) {
    expect(
      isQuietBotWatchdogReply({
        state: 'ready',
        turn: { ...turn, items: [item, ...turn.items!] },
      })
    ).toBe(false);
  }
  expect(isQuietBotWatchdogReply({ state: 'unavailable', reason: 'incomplete' })).toBe(false);
  expect(isQuietBotWatchdogReply({ state: 'ready', turn: { ...turn, finished: false } })).toBe(
    false
  );
});

it('uses exact author provenance, with no Session-parent inference', () => {
  expect(turnNotificationAudience(undefined)).toEqual({ kind: 'user' });
  expect(turnNotificationAudience({ v: 1, kind: 'human', userId: 'user-1' })).toEqual({
    kind: 'user',
  });
  expect(
    turnNotificationAudience({
      v: 1,
      kind: 'agent',
      sessionId: 'parent',
      turnId: 'parent-turn',
      name: 'Agent',
    })
  ).toEqual({ kind: 'agent', sessionId: 'parent', turnId: 'parent-turn' });
  expect(turnNotificationAudience({ v: 1, kind: 'system' })).toEqual({ kind: 'unknown' });
  expect(turnNotificationAudience({ kind: 'invalid' })).toEqual({ kind: 'unknown' });
});

it('alerts the human for _lodyStandaloneCreate without mutating causal agent sender provenance', () => {
  const senderAudience = turnNotificationAudience({
    v: 1,
    kind: 'agent',
    sessionId: 'orchestrator',
    turnId: 'turn-1',
    name: 'Orchestrator',
  });
  expect(senderAudience).toEqual({
    kind: 'agent',
    sessionId: 'orchestrator',
    turnId: 'turn-1',
  });
  expect(
    resolveEffectiveTurnAudience({
      senderAudience,
      inputConfig: { _lodyStandaloneCreate: true },
    })
  ).toEqual({ kind: 'user' });
  expect(
    resolveEffectiveTurnAudience({
      senderAudience,
      inputConfig: {},
    })
  ).toEqual(senderAudience);
});
