import { describe, expect, it } from 'vitest';
import {
  createBotChatDoc,
  type BotId,
  type SessionId,
  type WorkspaceBot,
  type WorkspaceId,
} from '@lody/shared';
import {
  aggregateBotChatDotState,
  buildBotChatAvatarMaskStyle,
  buildBotChatSharePath,
  computeAttentionBotChatIds,
  computeBotChatMenuItems,
  computeUnreadBotChatIds,
  findExistingBotChatForCreate,
  groupChannelViewChatsByBot,
  groupChannelViewRepresentativeChats,
  groupNormalViewBotChats,
  pickRepresentativeBotChat,
  resolveBotChatLeaveCopy,
} from '../src/components/bot/bot-chats-model';

const wsId = 'ws-ui' as WorkspaceId;
const aliceBotId = 'bot:primary:ws-ui:alice' as BotId;
const bobBotId = 'bot:primary:ws-ui:bob' as BotId;

const makeBot = (id: BotId, ownerUserId: string, name: string): WorkspaceBot => ({
  v: 1,
  id,
  kind: 'primary',
  ownerUserId,
  visibility: 'private',
  name,
  activeSessionId: `sess-${ownerUserId}` as SessionId,
  machineId: 'm-1' as never,
  createdAt: 100,
  updatedAt: 100,
  revision: 1,
});

describe('bot-chats-model', () => {
  const aliceBot = makeBot(aliceBotId, 'alice', 'Alice Bot');
  const bobBot = makeBot(bobBotId, 'bob', 'Bob Bot');
  const botsById = new Map<BotId, WorkspaceBot>([
    [aliceBotId, aliceBot],
    [bobBotId, bobBot],
  ]);

  it('groups normal view chats, hides solo non-main chats, and prioritizes main chat in channel view', () => {
    const main = createBotChatDoc({
      chatId: 'main',
      botId: aliceBotId,
      sessionId: 's-main' as SessionId,
      mainChatOf: aliceBotId,
      memberUserIds: [],
      createdBy: 'alice',
      now: 100,
    });
    const soloCustom = createBotChatDoc({
      chatId: 'solo',
      botId: aliceBotId,
      sessionId: 's-solo' as SessionId,
      memberUserIds: [],
      createdBy: 'alice',
      now: 300,
    });
    const group = createBotChatDoc({
      chatId: 'group',
      botId: aliceBotId,
      sessionId: 's-group' as SessionId,
      memberUserIds: ['bob'],
      createdBy: 'alice',
      now: 200,
    });
    const bobGroup = createBotChatDoc({
      chatId: 'bob-group',
      botId: bobBotId,
      sessionId: 's-bob' as SessionId,
      memberUserIds: ['alice'],
      createdBy: 'bob',
      now: 250,
    });

    const normal = groupNormalViewBotChats(
      [main, soloCustom, group, bobGroup],
      botsById,
      new Set(['group']),
      'alice'
    );
    expect(normal.pinned.map((c) => c.chatId)).toEqual(['group']);
    expect(normal.personal.map((c) => c.chatId)).toEqual(['main']);
    expect(normal.team.map((c) => c.chatId)).toEqual(['bob-group']);

    const byBot = groupChannelViewChatsByBot([soloCustom, main, group]);
    expect(byBot.get(aliceBotId)?.map((c) => c.chatId)).toEqual(['main', 'solo', 'group']);
    expect(pickRepresentativeBotChat(byBot.get(aliceBotId)!, new Set(['group']))?.chatId).toBe(
      'main'
    );
  });

  it('aggregates attention over unread dots and preserves Devin menu ordering and leave/delete copy', () => {
    const c1 = createBotChatDoc({
      chatId: 'c1',
      botId: aliceBotId,
      sessionId: 's1' as SessionId,
      memberUserIds: ['bob'],
      createdBy: 'alice',
      now: 100,
    });
    const c2 = createBotChatDoc({
      chatId: 'c2',
      botId: aliceBotId,
      sessionId: 's2' as SessionId,
      memberUserIds: [],
      createdBy: 'alice',
      now: 100,
    });

    expect(aggregateBotChatDotState([c1, c2], new Set(['c1']), new Set(['c2']))).toBe('attention');
    expect(aggregateBotChatDotState([c1, c2], new Set(['c1']), new Set())).toBe('unread');

    const menu = computeBotChatMenuItems({
      chat: c1,
      bot: aliceBot,
      currentUserId: 'alice',
      pinned: false,
      isUnread: true,
      canPin: true,
      allowLeave: true,
      isChannelView: true,
    });
    expect(menu).toEqual([
      'pin',
      'rename',
      'mark_read',
      'copy_link',
      'chat_settings',
      'bot_settings',
      'leave_or_delete',
    ]);

    expect(resolveBotChatLeaveCopy(c1, 'alice', 'Release', true).deleteChat).toBe(false);
    expect(resolveBotChatLeaveCopy(c2, 'alice', 'Scratch', true)).toMatchObject({
      mode: 'delete',
      deleteChat: true,
      title: 'Delete Scratch?',
    });
    expect(buildBotChatAvatarMaskStyle([3, 3, 20], [[17, 17, 16]], 1).maskComposite).toBe(
      'intersect'
    );
  });

  it('builds share paths and dedupes Normal-view chat creation against existing membership chats', () => {
    const main = createBotChatDoc({
      chatId: 'main',
      botId: aliceBotId,
      sessionId: 's-main' as SessionId,
      mainChatOf: aliceBotId,
      memberUserIds: [],
      createdBy: 'alice',
      now: 100,
    });
    const group = createBotChatDoc({
      chatId: 'chat-group',
      botId: aliceBotId,
      sessionId: 's-group' as SessionId,
      memberUserIds: ['bob'],
      createdBy: 'alice',
      now: 200,
    });

    expect(buildBotChatSharePath(' release ops ', main)).toBe(
      '/release%20ops/bots/bot%3Aprimary%3Aws-ui%3Aalice'
    );
    expect(buildBotChatSharePath('release', group)).toBe(
      '/release/bots/bot%3Aprimary%3Aws-ui%3Aalice?chatId=chat-group'
    );
    expect(buildBotChatSharePath('   ', group)).toBe('');

    expect(
      findExistingBotChatForCreate({
        chats: [main, group],
        botId: aliceBotId,
        memberUserIds: [],
        currentUserId: 'alice',
        layout: 'bubbles',
      })?.chatId
    ).toBe('main');
    expect(
      findExistingBotChatForCreate({
        chats: [main, group],
        botId: aliceBotId,
        memberUserIds: ['bob'],
        currentUserId: 'alice',
        layout: 'bubbles',
      })?.chatId
    ).toBe('chat-group');
    expect(
      findExistingBotChatForCreate({
        chats: [main, group],
        botId: aliceBotId,
        memberUserIds: ['bob'],
        currentUserId: 'alice',
        layout: 'rows',
      })
    ).toBeUndefined();
  });

  it('groups channel-view representative bots and computes live unread and attention chat sets', () => {
    const aliceMain = createBotChatDoc({
      chatId: 'main:alice',
      botId: aliceBotId,
      sessionId: 's-alice-main' as SessionId,
      mainChatOf: aliceBotId,
      memberUserIds: [],
      createdBy: 'alice',
      now: 100,
    });
    const aliceChannel = {
      ...createBotChatDoc({
        chatId: 'ch-release',
        botId: aliceBotId,
        sessionId: 's-ch-release' as SessionId,
        title: 'release',
        memberUserIds: ['bob'],
        createdBy: 'alice',
        now: 100,
      }),
      latestMessagePreview: 'Ready to tag v2',
      updatedAt: 500,
    };
    const bobMain = createBotChatDoc({
      chatId: 'main:bob',
      botId: bobBotId,
      sessionId: 's-bob-main' as SessionId,
      mainChatOf: bobBotId,
      memberUserIds: ['alice'],
      createdBy: 'bob',
      now: 150,
    });

    const byBot = groupChannelViewChatsByBot([aliceMain, aliceChannel, bobMain]);
    const grouped = groupChannelViewRepresentativeChats(
      byBot,
      botsById,
      new Set(['ch-release']),
      'alice'
    );
    expect(grouped.pinned.map((c) => c.botId)).toEqual([aliceBotId]);
    expect(grouped.team.map((c) => c.botId)).toEqual([bobBotId]);

    expect([...computeUnreadBotChatIds([aliceMain, aliceChannel], { 'ch-release': 400 })]).toEqual([
      'ch-release',
    ]);
    expect([...computeUnreadBotChatIds([aliceMain, aliceChannel], { 'ch-release': 500 })]).toEqual(
      []
    );
    expect([
      ...computeAttentionBotChatIds([aliceMain, aliceChannel], {
        c1: {
          v: 1,
          id: 'c1',
          forUserId: 'alice',
          botId: aliceBotId,
          sourceSessionId: 's-ch-release',
          kind: 'decision',
          status: 'active',
          priority: 0,
          isBlocking: true,
          urgency: 'important',
          engagementSource: 'auto',
          engagedAt: 100,
          title: 'Pick target',
          createdAt: 100,
          updatedAt: 100,
        },
      }),
    ]).toEqual(['main:alice', 'ch-release']);
  });
});
