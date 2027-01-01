import { describe, expect, it } from 'vitest';
import {
  applyBotChatFlockEvents,
  applyLeaveBotChat,
  canAccessBotChat,
  canLeaveBotChat,
  canRenameBotChat,
  createBotChatDoc,
  findMatchingBotChat,
  foldChannelThreads,
  formatBotChatDisplayTitle,
  getBotChatsFlockDocId,
  parseBotChatsFlockDocId,
  shouldDeleteBotChatOnLeave,
  type BotId,
  type SessionId,
  type WorkspaceId,
} from '../src';

const wsId = 'ws-group-1' as WorkspaceId;
const botId = 'bot:primary:ws-group-1:alice' as BotId;
const bot = { id: botId, ownerUserId: 'alice', isArchived: false };
const archivedBot = { id: botId, ownerUserId: 'alice', isArchived: true };

describe('bot-chats contracts', () => {
  it('routes group chats to {workspaceId}:bc under the Loro Streams prefix contract', () => {
    const docId = getBotChatsFlockDocId(wsId);
    expect(docId).toBe('ws-group-1:bc');
    expect(parseBotChatsFlockDocId(docId)).toBe(wsId);
    expect(parseBotChatsFlockDocId('bc:ws-group-1')).toBeNull();
  });

  it('enforces membership access, owner/creator rename, and archived fail-closed checks', () => {
    const chat = createBotChatDoc({
      chatId: 'chat-1',
      botId,
      sessionId: 'sess-1' as SessionId,
      memberUserIds: ['bob'],
      createdBy: 'alice',
      title: 'Release v2',
      now: 1000,
    });
    expect(canAccessBotChat(chat, bot, 'alice')).toBe(true);
    expect(canAccessBotChat(chat, bot, 'bob')).toBe(true);
    expect(canAccessBotChat(chat, bot, 'charlie')).toBe(false);
    expect(canAccessBotChat(chat, archivedBot, 'alice')).toBe(false);

    expect(canRenameBotChat(chat, bot, 'alice')).toBe(true);
    expect(canRenameBotChat(chat, bot, 'bob')).toBe(false);

    const mainChat = createBotChatDoc({
      chatId: 'chat-main',
      botId,
      sessionId: 'sess-main' as SessionId,
      mainChatOf: botId,
      memberUserIds: ['bob'],
      createdBy: 'alice',
      now: 1000,
    });
    expect(canRenameBotChat(mainChat, bot, 'alice')).toBe(false);
    expect(canLeaveBotChat(mainChat, bot, 'alice')).toBe(false);
    expect(canLeaveBotChat(mainChat, bot, 'bob')).toBe(true);
  });

  it('deletes only when the last member leaves a non-main chat', () => {
    const solo = createBotChatDoc({
      chatId: 'chat-solo',
      botId,
      sessionId: 'sess-1' as SessionId,
      memberUserIds: [],
      createdBy: 'alice',
      now: 1000,
    });
    expect(shouldDeleteBotChatOnLeave(solo, 'alice')).toBe(true);
    expect(applyLeaveBotChat(solo, 'alice', 2000)).toEqual({ deleted: true });

    const shared = createBotChatDoc({
      chatId: 'chat-shared',
      botId,
      sessionId: 'sess-2' as SessionId,
      memberUserIds: ['bob'],
      createdBy: 'alice',
      now: 1000,
    });
    expect(shouldDeleteBotChatOnLeave(shared, 'bob')).toBe(false);
    const left = applyLeaveBotChat(shared, 'bob', 2000);
    expect(left.deleted).toBe(false);
    expect(left.chat?.memberUserIds).toEqual(['alice']);
  });

  it('matches Devin naming fallbacks, compose dedup, and >5 thread folding', () => {
    const main = createBotChatDoc({
      chatId: 'chat-main',
      botId,
      sessionId: 'sess-m' as SessionId,
      mainChatOf: botId,
      memberUserIds: [],
      createdBy: 'alice',
      now: 1000,
    });
    const unnamed = createBotChatDoc({
      chatId: 'chat-u',
      botId,
      sessionId: 'sess-u' as SessionId,
      memberUserIds: ['bob'],
      createdBy: 'alice',
      now: 1000,
    });
    expect(
      formatBotChatDisplayTitle({
        chat: main,
        botName: 'Atlas',
        currentUserId: 'alice',
        resolveMemberName: (u) => u.toUpperCase(),
        mode: 'rows',
      })
    ).toBe('Main chat');
    expect(
      formatBotChatDisplayTitle({
        chat: unnamed,
        botName: 'Atlas',
        currentUserId: 'alice',
        resolveMemberName: (u) => (u === 'bob' ? 'Bob' : u),
        mode: 'rows',
      })
    ).toBe('Bob');
    expect(
      formatBotChatDisplayTitle({
        chat: unnamed,
        botName: 'Atlas',
        currentUserId: 'alice',
        resolveMemberName: (u) => u,
        mode: 'bubbles',
      })
    ).toBe('Atlas & 1 person');

    expect(findMatchingBotChat([main, unnamed], botId, 'alice', ['bob'])?.chatId).toBe('chat-u');
    expect(findMatchingBotChat([main, unnamed], botId, 'alice', [])?.chatId).toBe('chat-main');

    const threads = ['t1', 't2', 't3', 't4', 't5', 't6'].map((id) => ({ id }));
    const folded = foldChannelThreads(threads, 't6', false);
    expect(folded.visible.map((t) => t.id)).toEqual(['t1', 't2', 't3', 't4', 't6']);
    expect(folded.hiddenCount).toBe(1);
    expect(foldChannelThreads(threads, 't6', true).hiddenCount).toBe(0);
  });

  it('applies live Flock upsert and delete events deterministically', () => {
    const doc = createBotChatDoc({
      chatId: 'chat-ev',
      botId,
      sessionId: 'sess-ev' as SessionId,
      memberUserIds: ['bob'],
      createdBy: 'alice',
      now: 1000,
    });
    const afterAdd = applyBotChatFlockEvents({}, [{ key: ['chat', doc.chatId], value: doc }]);
    expect(afterAdd[doc.chatId]?.memberUserIds).toEqual(['alice', 'bob']);
    const afterDelete = applyBotChatFlockEvents(afterAdd, [
      { key: ['chat', doc.chatId], value: undefined },
    ]);
    expect(afterDelete[doc.chatId]).toBeUndefined();
  });
});
