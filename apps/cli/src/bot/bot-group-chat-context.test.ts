import { describe, expect, it } from 'vitest';
import { createBotChatDoc, type BotId, type SessionId } from '@lody/shared';
import { formatGroupChatContextHeader } from './bot-group-chat-context';

describe('bot-group-chat-context', () => {
  it('reports channel members, owner, sender, and joined/left delta since previous turn', () => {
    const botId = 'bot:primary:ws-1:alice' as BotId;
    const chat = createBotChatDoc({
      chatId: 'chat_release',
      botId,
      sessionId: 'sess-release' as SessionId,
      title: 'release-v2',
      memberUserIds: ['bob', 'carol'],
      createdBy: 'alice',
      now: 1000,
    });
    const names: Record<string, string> = {
      alice: 'Alice',
      bob: 'Bob',
      carol: 'Carol',
      dave: 'Dave',
    };
    const header = formatGroupChatContextHeader({
      chat,
      ownerUserId: 'alice',
      requesterUserId: 'carol',
      previousMemberUserIds: ['alice', 'bob', 'dave'],
      resolveMemberName: (id) => names[id] ?? id,
    });
    expect(header).toContain('<group_chat_members>');
    expect(header).toContain('channel: release-v2');
    expect(header).toContain('bot_owner: Alice (alice)');
    expect(header).toContain('joined_since_last_turn: Carol (carol)');
    expect(header).toContain('left_since_last_turn: Dave (dave)');
    expect(header).toContain('sender: Carol (carol)');
  });
});
