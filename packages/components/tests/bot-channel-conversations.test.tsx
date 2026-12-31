/** @vitest-environment jsdom */
import type { BotConnectionDoc, SessionMeta } from '@lody/shared';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import {
  BotChannelConversations,
  listBotChannelConversations,
} from '../src/components/bot/bot-channel-conversations';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (_key: string, fallback: string) => fallback }),
}));

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const session = (id: string, bot: unknown, fields: Record<string, unknown> = {}) =>
  ({
    id,
    title: id,
    createdAt: '2026-12-01T00:00:00.000Z',
    bot,
    ...fields,
  }) as unknown as SessionMeta;
const channel = (id: string, connection: string, fields?: Record<string, unknown>) =>
  session(
    id,
    {
      version: 1,
      botId: 'atlas',
      contextKind: 'channel',
      contextKey: `channel:${connection}:group:42`,
    },
    fields
  );

const sessions = [
  channel('feedback', 'discord-1', { lastMessageAt: 10 }),
  channel('ideas', 'removed', { lastMessageAt: 20 }),
  channel('restarted', 'discord-1', { isArchived: true }),
  session('chat', { version: 1, botId: 'atlas' }),
  session('trigger', { version: 1, botId: 'atlas', contextKind: 'trigger' }),
  session('other', { version: 1, botId: 'other', contextKind: 'channel' }),
];

it("lists only the Bot's current channel conversations, freshest first", () => {
  expect(listBotChannelConversations(sessions, 'atlas').map(({ id }) => id)).toEqual([
    'ideas',
    'feedback',
  ]);
  expect(listBotChannelConversations(sessions, null)).toEqual([]);
});

it('opens a conversation, also one whose channel was disconnected', async () => {
  const onOpenSession = vi.fn();
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <BotChannelConversations
        conversations={listBotChannelConversations(sessions, 'atlas')}
        connections={
          [
            { id: 'discord-1', pluginId: 'discord', title: 'Lody server' },
          ] as unknown as BotConnectionDoc[]
        }
        now={new Date('2026-12-02T00:00:00.000Z')}
        onOpenSession={onOpenSession}
      />
    )
  );
  const row = (id: string) =>
    container.querySelector<HTMLElement>(`[data-bot-channel-conversation="${id}"]`)!;
  expect(row('feedback').textContent).toContain('Lody server');
  expect(row('ideas').textContent).not.toContain('Lody server');
  await act(async () => row('ideas').querySelector('button')!.click());
  expect(onOpenSession.mock.calls).toEqual([['ideas']]);
  await act(async () => root.unmount());
  container.remove();
});
