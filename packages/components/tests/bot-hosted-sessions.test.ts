import type { SessionMeta } from '@lody/shared';
import { describe, expect, it } from 'vitest';
import { resolveBotHostedSessions, type BotSessionHost } from '../src/lib/bot-hosted-sessions';

const session = (id: string, fields: Record<string, unknown> = {}) =>
  ({ id, userId: 'me', ...fields }) as unknown as SessionMeta;
const chat = (id: string, botId: string, contextKind?: string) =>
  session(id, { bot: { version: 1, botId, ...(contextKind ? { contextKind } : {}) } });
const own: BotSessionHost = { botId: 'atlas', chatSessionId: 'atlas-chat', access: 'own-private' };

const resolve = (sessions: SessionMeta[], hosts: BotSessionHost[] = [own]) =>
  Object.fromEntries(resolveBotHostedSessions(sessions, hosts, 'me'));

describe('resolveBotHostedSessions', () => {
  it('places what a Bot opened, and what those conversations opened, with the Bot', () => {
    expect(
      resolve([
        chat('atlas-chat', 'atlas'),
        session('child', { openedByBotId: 'atlas', openedBySessionId: 'atlas-chat' }),
        session('grandchild', { openedBySessionId: 'child' }),
        session('tab', { parentSessionId: 'child' }),
        session('from-tab', { openedBySessionId: 'tab', openedByRootSessionId: 'child' }),
      ])
    ).toEqual({ child: 'atlas', grandchild: 'atlas', 'from-tab': 'atlas' });
  });

  it('places channel conversations with their Bot but not the Bot chat itself', () => {
    expect(resolve([chat('atlas-chat', 'atlas'), chat('discord', 'atlas', 'channel')])).toEqual({
      discord: 'atlas',
    });
  });

  // Adding a conversation to a work item stamps `openedByBotId`; only its opener says who started it.
  it("leaves the user's own conversations in the Session list, even handed to a Bot", () => {
    expect(
      resolve([
        chat('atlas-chat', 'atlas'),
        session('mine', { workItemId: 'mine', openedByBotId: 'atlas' }),
        session('opened-by-mine', { openedBySessionId: 'mine' }),
        session('opened-by-mine-then-handed', {
          openedBySessionId: 'mine',
          workItemId: 'mine',
          openedByBotId: 'atlas',
        }),
      ])
    ).toEqual({});
  });

  it('keeps a child with its Bot after the conversation that opened it was reset or deleted', () => {
    expect(
      resolve([
        chat('atlas-old-chat', 'atlas'),
        session('before-reset', { openedByBotId: 'atlas', openedBySessionId: 'atlas-old-chat' }),
        session('opener-deleted', { openedByBotId: 'atlas', openedBySessionId: 'deleted-chat' }),
      ])
    ).toEqual({ 'before-reset': 'atlas', 'opener-deleted': 'atlas' });
  });

  it('returns conversations to the Session list when their Bot cannot be opened', () => {
    const child = session('child', { openedByBotId: 'gone', openedBySessionId: 'gone-chat' });
    expect(resolve([chat('gone-chat', 'gone'), child])).toEqual({});
    expect(resolve([chat('gone-chat', 'gone'), child], [])).toEqual({});
  });

  it('hosts team conversations for shared-team and own-team Bots while keeping background contexts and their children owner-only', () => {
    const sharedTeam: BotSessionHost = {
      botId: 'team',
      chatSessionId: 'team-shared-chat',
      access: 'shared-team',
    };
    const ownTeam: BotSessionHost = {
      botId: 'team',
      chatSessionId: 'team-shared-chat',
      access: 'own-team',
    };
    const sessions = [
      chat('team-shared-chat', 'team'),
      chat('team-old-chat', 'team'),
      session('for-me', { openedByBotId: 'team', openedBySessionId: 'team-shared-chat' }),
      session('for-them', {
        userId: 'them',
        openedByBotId: 'team',
        openedBySessionId: 'team-shared-chat',
      }),
      session('grandchild', { userId: 'third', openedBySessionId: 'for-them' }),
      session('before-reset', {
        userId: 'them',
        openedByBotId: 'team',
        openedBySessionId: 'team-old-chat',
      }),
      session('handed-theirs', { userId: 'them', workItemId: 'w1', openedByBotId: 'team' }),
      session('unrelated-theirs', { userId: 'them' }),
      chat('their-channel', 'team', 'channel'),
      session('channel-child', {
        userId: 'them',
        openedByBotId: 'team',
        openedBySessionId: 'their-channel',
      }),
    ];

    expect(resolve(sessions, [sharedTeam])).toEqual({
      'for-me': 'team',
      'for-them': 'team',
      grandchild: 'team',
      'before-reset': 'team',
    });
    expect(resolve(sessions, [ownTeam])).toEqual({
      'for-me': 'team',
      'for-them': 'team',
      grandchild: 'team',
      'before-reset': 'team',
      'their-channel': 'team',
      'channel-child': 'team',
    });
  });

  it('survives a cycle of openers', () => {
    expect(
      resolve([session('a', { openedBySessionId: 'b' }), session('b', { openedBySessionId: 'a' })])
    ).toEqual({});
  });
});
