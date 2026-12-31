import { describe, expect, it } from 'vitest';
import {
  WORKSPACE_BOT_VERSION,
  applyTextRewrites,
  createSpecialistBotId,
  derivePrimaryBotId,
  type BotId,
  type MachineId,
  type SessionId,
  type WorkspaceBot,
  type WorkspaceId,
} from '@lody/shared';
import {
  readDirectColleagueMessage,
  resolveColleagueMentionTarget,
  resolveColleagueSendBlock,
} from '../src/components/bot/bot-collab-request-send';
import {
  buildBotMentionItems,
  buildBotMentionRewrites,
  hydrateBotMentionsFromText,
  selectBotMentionCandidates,
  type BotMentionItem,
} from '../src/components/mentions/mention-bot-source';

const wsId = 'ws-collab' as WorkspaceId;
const machineId = 'machine-1' as MachineId;

function makeBot(
  overrides: Partial<WorkspaceBot> & Pick<WorkspaceBot, 'id' | 'ownerUserId' | 'name'>
): WorkspaceBot {
  return {
    v: WORKSPACE_BOT_VERSION,
    kind: 'primary',
    visibility: 'workspace',
    activeSessionId: `sess-${overrides.id}` as SessionId,
    machineId,
    createdAt: 100,
    updatedAt: 100,
    revision: 1,
    ...overrides,
  };
}

function expand(text: string, items: readonly BotMentionItem[]) {
  const hydrated = hydrateBotMentionsFromText(text, items);
  const rewrites = buildBotMentionRewrites(text, hydrated.mentions, items);
  return { hydrated, ...applyTextRewrites(text, rewrites) };
}

describe('Bot mention source and direct colleague request routing', () => {
  const alicePrimary = makeBot({
    id: derivePrimaryBotId(wsId, 'user-alice-1'),
    ownerUserId: 'user-alice-1',
    name: 'Atlas',
  });
  const bobPrimary = makeBot({
    id: derivePrimaryBotId(wsId, 'user-bob-1'),
    ownerUserId: 'user-bob-1',
    name: 'Beacon',
  });
  const alicePrivate = makeBot({
    id: createSpecialistBotId('user-alice-1', 'priv') as BotId,
    kind: 'specialist',
    ownerUserId: 'user-alice-1',
    visibility: 'private',
    name: 'Alice Secret',
  });
  const aliceShared = makeBot({
    id: createSpecialistBotId('user-alice-1', 'rel') as BotId,
    kind: 'specialist',
    ownerUserId: 'user-alice-1',
    visibility: 'workspace',
    name: 'Release Bot',
  });

  const allBots = [alicePrimary, bobPrimary, alicePrivate, aliceShared];
  const memberNames = new Map([
    ['user-alice-1', 'Alice'],
    ['user-bob-1', 'Bob'],
  ]);
  const itemsForBob = buildBotMentionItems(allBots, 'user-bob-1', memberNames);

  it('excludes caller and private teammate Bots while matching colleague display name and Bot name', () => {
    expect(itemsForBob.map((item) => item.value)).toEqual([alicePrimary.id, aliceShared.id]);
    expect(itemsForBob[0]).toMatchObject({
      slug: 'Alice',
      label: 'Alice',
      isColleaguePrimary: true,
    });
    expect(selectBotMentionCandidates(itemsForBob, 'Atlas').map((item) => item.value)).toEqual([
      alicePrimary.id,
    ]);
    expect(selectBotMentionCandidates(itemsForBob, 'Alice')[0]?.value).toBe(alicePrimary.id);
  });

  it('hydrates and expands @Colleague mentions into structured bot spans', () => {
    const { hydrated, text, spans } = expand('@Alice confirm the release window', itemsForBob);

    expect(hydrated.mentions).toEqual([
      expect.objectContaining({ kind: 'bot', value: alicePrimary.id, start: 0, end: 6 }),
    ]);
    expect(text).toBe(`[Bot: Alice (botId: ${alicePrimary.id})] confirm the release window`);
    expect(spans).toEqual([
      expect.objectContaining({ kind: 'bot', label: 'Alice', target: alicePrimary.id }),
    ]);
  });

  const read = (draft: string, hasAttachments = false) => {
    const { text, spans } = expand(draft, itemsForBob);
    return readDirectColleagueMessage({
      inputBlocks: [{ type: 'text', text, spans }],
      hasAttachments,
      bots: allBots,
      currentUserId: 'user-bob-1',
      workspaceId: wsId,
    });
  };
  const target = (draft: string) =>
    resolveColleagueMentionTarget(
      hydrateBotMentionsFromText(draft, itemsForBob).mentions,
      itemsForBob
    );

  it('delivers the whole message wherever the colleague is mentioned', () => {
    expect(read('@Alice confirm the release window')).toMatchObject({
      kind: 'message',
      message: { targetBot: alicePrimary, text: '@Alice confirm the release window' },
    });
    expect(read('Could @Alice check the release time')).toMatchObject({
      kind: 'message',
      message: { targetBot: alicePrimary, text: 'Could @Alice check the release time' },
    });
    expect(target('Could @Alice check the release time')).toMatchObject({
      kind: 'single',
      item: { value: alicePrimary.id },
    });
  });

  it('keeps specialist and multi-Bot messages with the sender’s own assistant', () => {
    expect(read('@Release-Bot check the build')).toBeNull();
    expect(target('@Release-Bot check the build')).toBeNull();
    expect(read('@Alice and @Release-Bot check the build')).toBeNull();
    expect(target('@Alice and @Release-Bot check the build')).toEqual({ kind: 'multiple' });
  });

  it('needs text or an attachment beside the mention', () => {
    expect(read('@Alice ')).toEqual({ kind: 'empty' });
    expect(read('@Alice ', true)).toMatchObject({ kind: 'message' });
  });

  it('refuses in an encrypted workspace only what a request row cannot carry', () => {
    const check = (text: string, hasAttachments: boolean, encrypted = true) =>
      resolveColleagueSendBlock({ encrypted, text, hasAttachments });
    expect(check('short', false)).toBeNull();
    expect(check('short', true)).toBe('encrypted_attachments');
    expect(check('x'.repeat(20_000), false)).toBe('encrypted_long_text');
    expect(check('x'.repeat(20_000), true, false)).toBeNull();
  });

  it('offers own Primary Bot, own Specialist Bots, and shared Team Bots under direct scope without colleague Primary Bots', () => {
    const directForBob = buildBotMentionItems(allBots, 'user-bob-1', memberNames, {
      scope: 'direct',
    });
    expect(directForBob.map((item) => item.value)).toEqual([bobPrimary.id, aliceShared.id]);
    expect(directForBob[0]).toMatchObject({
      slug: 'Beacon',
      label: 'Beacon',
      isColleaguePrimary: false,
      isSharedSpecialist: false,
    });
    expect(directForBob[1]).toMatchObject({
      slug: 'Release-Bot',
      label: 'Release Bot',
      isColleaguePrimary: false,
      isSharedSpecialist: true,
    });

    const directForAlice = buildBotMentionItems(allBots, 'user-alice-1', memberNames, {
      scope: 'direct',
    });
    expect(directForAlice.map((item) => item.value)).toEqual([
      alicePrimary.id,
      alicePrivate.id,
      aliceShared.id,
    ]);

    const expanded = expand('@Beacon remember this decision', directForBob);
    expect(expanded.text).toBe(`[Bot: Beacon (botId: ${bobPrimary.id})] remember this decision`);
    expect(expanded.spans).toEqual([
      expect.objectContaining({ kind: 'bot', label: 'Beacon', target: bobPrimary.id }),
    ]);
  });
});
