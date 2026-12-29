import type { SessionMeta } from '@lody/shared';
import { describe, expect, it } from 'vitest';
import { resolveBotHostedSessions, type BotSessionHost } from '../src/lib/bot-hosted-sessions';

const session = (id: string, fields: Record<string, unknown> = {}) =>
  ({ id, userId: 'me', ...fields }) as unknown as SessionMeta;
const chat = (id: string, botId: string, contextKind?: string) =>
  session(id, { bot: { version: 1, botId, ...(contextKind ? { contextKind } : {}) } });
const own: BotSessionHost = { botId: 'atlas', chatSessionId: 'atlas-chat', owned: true };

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

  it("shows only the user's own share of a teammate's Bot", () => {
    const team: BotSessionHost = { botId: 'team', chatSessionId: 'my-team-chat', owned: false };
    expect(
      resolve(
        [
          chat('my-team-chat', 'team'),
          session('for-me', { openedByBotId: 'team', openedBySessionId: 'my-team-chat' }),
          session('for-them', {
            userId: 'them',
            openedByBotId: 'team',
            openedBySessionId: 'their-team-chat',
          }),
          chat('their-channel', 'team', 'channel'),
        ],
        [team]
      )
    ).toEqual({ 'for-me': 'team' });
  });

  it('survives a cycle of openers', () => {
    expect(
      resolve([session('a', { openedBySessionId: 'b' }), session('b', { openedBySessionId: 'a' })])
    ).toEqual({});
  });
});
