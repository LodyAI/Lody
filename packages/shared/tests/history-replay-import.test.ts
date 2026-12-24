import { describe, expect, it } from 'vitest';

import type { MessageContent } from '../src/ai';
import { buildHistoryReplayImport } from '../src/acp/history-replay-import';
import { parseSessionNotification, type AcpSessionNotification } from '../src/acp/schema';

function makeNotification(update: unknown): AcpSessionNotification {
  return parseSessionNotification({ sessionId: 'codex-session-1', update });
}

function contentsOf(entry: { items?: unknown }): MessageContent[] {
  return (Array.isArray(entry.items) ? entry.items : []) as MessageContent[];
}

const codexProvider = { cliType: 'builtin', agentType: 'codex' } as const;
const claudeProvider = { cliType: 'builtin', agentType: 'claude' } as const;

describe('buildHistoryReplayImport', () => {
  it('retains phase boundaries in imported assistant history', () => {
    const result = buildHistoryReplayImport(
      [
        makeNotification({
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'Hi' },
        }),
        ...(
          [
            ['Working', 'commentary'],
            ['Done', 'final_answer'],
          ] as const
        ).map(([text, messagePhase]) =>
          makeNotification({
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text },
            _meta: { lody: { messagePhase } },
          })
        ),
      ],
      { provider: codexProvider, acpSessionId: 'codex-session-1', mode: 'imported_snapshot' }
    );
    expect(contentsOf(result.history[1]!)).toEqual([
      { type: 'text', text: 'Working', messagePhase: 'commentary' },
      { type: 'text', text: 'Done', messagePhase: 'final_answer' },
    ]);
  });

  it('keeps only a marker for tool images in imported history, with tool state and text', () => {
    const result = buildHistoryReplayImport(
      [
        makeNotification({
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'Inspect the page' },
        }),
        makeNotification({
          sessionUpdate: 'tool_call',
          toolCallId: 'screenshot',
          title: 'Screenshot',
          kind: 'other',
          status: 'completed',
          content: [
            {
              type: 'content',
              content: { type: 'image', mimeType: 'image/png', data: 'DROP_IMPORT_IMAGE' },
            },
            {
              type: 'content',
              content: {
                type: 'resource',
                resource: {
                  uri: 'synthetic://image',
                  mimeType: 'image/png',
                  blob: 'DROP_IMPORT_BLOB',
                },
              },
            },
            { type: 'content', content: { type: 'text', text: 'Page inspected' } },
            { type: 'content', content: { type: 'audio', mimeType: 'audio/wav', data: 'AUDIO' } },
            {
              type: 'content',
              content: {
                type: 'resource',
                resource: {
                  uri: 'https://example.invalid/report.pdf',
                  mimeType: 'application/pdf',
                  blob: 'DROP_IMPORT_PDF',
                },
              },
            },
          ],
        }),
      ],
      { provider: codexProvider, acpSessionId: 'codex-session-1', mode: 'imported_snapshot' }
    );
    expect(result.droppedNotifications).toBe(0);
    expect(result.history).toHaveLength(2);
    const omitted = {
      type: 'content',
      content: {
        type: 'image',
        data: '',
        mimeType: 'image/png',
        _meta: { lody: { imageOmitted: true } },
      },
    };
    expect(contentsOf(result.history[1]!)).toMatchObject([
      {
        type: 'tool_call',
        toolCallId: 'screenshot',
        title: 'Screenshot',
        status: 'completed',
        content: [
          omitted,
          omitted,
          { type: 'content', content: { type: 'text', text: 'Page inspected' } },
          { type: 'content', content: { type: 'audio', mimeType: 'audio/wav', data: 'AUDIO' } },
          {
            type: 'content',
            content: {
              type: 'resource',
              resource: {
                uri: 'https://example.invalid/report.pdf',
                mimeType: 'application/pdf',
                blob: '',
              },
            },
          },
        ],
      },
    ]);
    expect(JSON.stringify(result.history)).not.toContain('DROP_IMPORT');
  });

  it('projects Codex user chunks into a single resumable user history entry', () => {
    const result = buildHistoryReplayImport(
      [
        makeNotification({
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'hello ' },
        }),
        makeNotification({
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'world' },
        }),
      ],
      {
        acpSessionId: 'codex-session-1',
        provider: codexProvider,
        userId: 'user-1',
        now: () => '2026-05-14T00:00:00.000Z',
        createId: () => 'turn-1',
      }
    );

    expect(result.droppedNotifications).toBe(0);
    expect(result.history).toHaveLength(1);
    expect(result.history[0]?.role).toBe('user');
    expect(contentsOf(result.history[0]!).map((item) => item.type)).toEqual(['text']);
    expect(
      (contentsOf(result.history[0]!)[0] as Extract<MessageContent, { type: 'text' }>).text
    ).toBe('hello world');
    expect(result.history[0]?.inputConfig).toMatchObject({
      prompt: 'hello world',
      cliType: 'builtin',
      agentType: 'codex',
      resume: 'codex-session-1',
    });
    expect(result.history[0]?.finished).toBe(true);
    expect(result.history[0]?.read).toBe(true);
    expect(result.history[0]?.status).toBe('seen');
  });

  it('can import Codex user chunks as handled snapshot history', () => {
    const result = buildHistoryReplayImport(
      [
        makeNotification({
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'already answered' },
        }),
      ],
      {
        acpSessionId: 'codex-session-1',
        provider: codexProvider,
        mode: 'imported_snapshot',
        now: () => '2026-05-14T00:00:00.000Z',
        createId: () => 'turn-1',
      }
    );

    expect(result.history).toHaveLength(1);
    expect(result.history[0]?.status).toBe('handled');
    expect(result.history[0]?.inputConfig).toMatchObject({
      prompt: 'already answered',
      cliType: 'builtin',
      agentType: 'codex',
    });
    expect(result.history[0]?.inputConfig?.resume).toBeUndefined();
  });

  it('imports recovered Codex tool calls with ACP 1.2 message ids without duplication', () => {
    const result = buildHistoryReplayImport(
      [
        makeNotification({
          sessionUpdate: 'user_message_chunk',
          messageId: 'item-user-1',
          content: { type: 'text', text: 'List the files' },
        }),
        makeNotification({
          sessionUpdate: 'tool_call',
          toolCallId: 'call-ls',
          title: 'List files',
          kind: 'read',
          status: 'in_progress',
        }),
        makeNotification({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-ls',
          status: 'completed',
          rawOutput: {
            output: 'Chunk ID: abc123\nProcess exited with code 0\nOutput:\nREADME.md\nsrc\n',
          },
        }),
        makeNotification({
          sessionUpdate: 'agent_message_chunk',
          messageId: 'item-agent-1',
          content: { type: 'text', text: 'The directory contains README.md and src.' },
        }),
      ],
      {
        acpSessionId: 'codex-session-1',
        provider: codexProvider,
        mode: 'imported_snapshot',
        now: () => '2026-07-10T00:00:00.000Z',
        createId: (() => {
          let index = 0;
          return () => `turn-${index++}`;
        })(),
      }
    );

    expect(result.droppedNotifications).toBe(0);
    expect(result.history.map((entry) => entry.role)).toEqual(['user', 'assistant']);
    const assistantItems = contentsOf(result.history[1]!);
    expect(assistantItems.map((item) => item.type)).toEqual(['tool_call', 'text']);
    expect(assistantItems.filter((item) => item.type === 'tool_call')).toHaveLength(1);
    expect(assistantItems[0]).toMatchObject({
      type: 'tool_call',
      toolCallId: 'call-ls',
      title: 'List files',
      kind: 'read',
      status: 'completed',
    });
  });

  it('drops non-text user chunks instead of importing unsupported content', () => {
    const result = buildHistoryReplayImport(
      [
        makeNotification({
          sessionUpdate: 'user_message_chunk',
          content: { type: 'image', data: 'aW1hZ2U=', mimeType: 'image/png' },
        }),
      ],
      {
        acpSessionId: 'codex-session-1',
        provider: codexProvider,
      }
    );

    expect(result.history).toEqual([]);
    expect(result.droppedNotifications).toBe(1);
  });
});
