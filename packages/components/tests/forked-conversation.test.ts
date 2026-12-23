import { FORKED_CONVERSATION_MIME_TYPE, type SessionId } from '@lody/shared';
import { describe, expect, it } from 'vitest';

import {
  buildForkedConversationDraft,
  findForkedConversationBlock,
} from '../src/lib/forked-conversation';

type DraftOptions = Parameters<typeof buildForkedConversationDraft>[0];

const history = [
  { role: 'user', timestamp: '2026-09-10T00:00:00Z', items: [{ type: 'text', text: 'Fix login' }] },
  { role: 'assistant', timestamp: '2026-09-10T00:01:00Z', items: [{ type: 'text', text: 'Done' }] },
] as DraftOptions['history'];
const sessionId = 'source' as SessionId;

describe('buildForkedConversationDraft', () => {
  it('snapshots the conversation as a marked file named after it', async () => {
    const { file, context } = buildForkedConversationDraft(
      { history, title: 'a/b: "login"\n redirect' },
      { sessionId, throughTurnId: 'turn-2' }
    );
    expect(file.name).toBe('a b login redirect.md');
    expect(file.type).toBe(FORKED_CONVERSATION_MIME_TYPE);
    const text = await file.text();
    expect(text).toContain('Fix login');
    expect(text).toContain('Done');
    expect(context).toMatchObject({
      sourceSessionId: sessionId,
      sourceTitle: 'a/b: "login"\n redirect',
      throughTurnId: 'turn-2',
    });
    expect(context.estimatedTokens).toBeGreaterThan(0);
    expect(context.overBudget).toBeUndefined();
  });

  it('carries the history the source was itself forked from', async () => {
    const { file } = buildForkedConversationDraft(
      { history, title: 'Second', forkedHistory: 'Oldest decision' },
      { sessionId }
    );
    const text = await file.text();
    expect(text.indexOf('Oldest decision')).toBeGreaterThanOrEqual(0);
    expect(text.indexOf('Oldest decision')).toBeLessThan(text.indexOf('Fix login'));
  });

  it('keeps every message of a very long conversation and says so', async () => {
    const long = 'word '.repeat(40_000);
    const { file, context } = buildForkedConversationDraft(
      {
        history: [
          { ...history[0], items: [{ type: 'text', text: `${long}END` }] },
        ] as DraftOptions['history'],
        title: 'Long',
      },
      { sessionId }
    );
    expect(await file.text()).toContain('END');
    expect(context.overBudget).toBe(true);
  });
});

describe('findForkedConversationBlock', () => {
  it('finds the marked user attachment among other items', () => {
    const block = { type: 'file', fileId: 'f1', mimeType: FORKED_CONVERSATION_MIME_TYPE };
    expect(
      findForkedConversationBlock([
        { role: 'system' },
        { role: 'assistant', items: [{ ...block, fileId: 'agent-file' }] },
        { role: 'user', items: [{ type: 'file', mimeType: 'text/markdown' }, block] },
      ])
    ).toBe(block);
    expect(findForkedConversationBlock([{ role: 'user', items: [] }])).toBeUndefined();
  });
});
