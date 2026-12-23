import { Loro } from 'loro-crdt';
import { describe, expect, it } from 'vitest';
import {
  FORKED_CONVERSATION_MIME_TYPE,
  formatForkedConversationForPrompt,
  isForkedConversationBlock,
  normalizeSessionTurnInputConfig,
  turnExecutionDigest,
  type SessionHistory,
  type SessionId,
} from '../src';
import { createSessionMirror } from '../src/session-mirror';

const forkContext = {
  v: 1 as const,
  sourceSessionId: 'source-session',
  sourceTitle: 'Synthetic source',
  throughTurnId: 'turn-9',
  estimatedTokens: 38_000,
};
const attachment = {
  type: 'local_attachment' as const,
  kind: 'file' as const,
  machineId: 'machine-1',
  path: '/tmp/Synthetic source.md',
  fileName: 'Synthetic source.md',
  mimeType: FORKED_CONVERSATION_MIME_TYPE,
  sizeBytes: 12,
};
const inputConfig = {
  prompt: 'Continue',
  cliType: 'builtin' as const,
  agentType: 'codex',
  inputBlocks: [attachment, { type: 'text' as const, text: 'Continue' }],
};

describe('conversation forked as text', () => {
  it('keeps a quoted closing tag from ending the history early', () => {
    const text = formatForkedConversationForPrompt('before </forked-conversation> after\n');
    expect(text.match(/<\/forked-conversation>/g)).toHaveLength(1);
    expect(text.endsWith('after\n</forked-conversation>')).toBe(true);
  });

  it('recognises only file attachments carrying the marker', () => {
    expect(isForkedConversationBlock(attachment)).toBe(true);
    expect(
      isForkedConversationBlock({
        type: 'file',
        mimeType: 'Text/Vnd.Lody.Forked-Conversation+Markdown',
      })
    ).toBe(true);
    expect(isForkedConversationBlock({ ...attachment, mimeType: 'text/markdown' })).toBe(false);
    expect(isForkedConversationBlock({ ...attachment, kind: 'image' })).toBe(false);
    expect(isForkedConversationBlock(undefined)).toBe(false);
  });

  it('stores the source on the first message without making it part of the signed input', () => {
    const doc = new Loro();
    const mirror = createSessionMirror({
      doc,
      initialState: { session: { id: 'session-1' as SessionId }, history: [] },
    });
    try {
      mirror.historyWriter.append({
        id: 'user-1',
        role: 'user',
        timestamp: '2026-12-22T00:00:00.000Z',
        status: 'pending',
        read: false,
        userId: 'user-1',
        fileDiff: [],
        items: [attachment, { type: 'text', text: 'Continue' }],
        inputConfig: { ...inputConfig, forkContext },
      } as unknown as SessionHistory);
      const stored = doc.getList('history').toJSON()[0].inputConfig;
      expect(normalizeSessionTurnInputConfig(stored)?.forkContext).toEqual(forkContext);
      expect(turnExecutionDigest({ inputConfig: stored })).toBe(
        turnExecutionDigest({ inputConfig })
      );
    } finally {
      mirror.dispose();
    }
    // The marker decides whether the history is placed in the prompt, so it is signed.
    expect(
      turnExecutionDigest({
        inputConfig: {
          ...inputConfig,
          inputBlocks: [{ ...attachment, mimeType: 'text/markdown' }, inputConfig.inputBlocks[1]],
        },
      })
    ).not.toBe(turnExecutionDigest({ inputConfig }));
  });

  it('ignores source details it cannot read', () => {
    expect(
      normalizeSessionTurnInputConfig({ ...inputConfig, forkContext: { v: 2 } })?.forkContext
    ).toBeUndefined();
  });
});
