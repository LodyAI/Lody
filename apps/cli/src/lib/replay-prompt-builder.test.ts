import { describe, it, expect } from 'vitest';
import {
  FORKED_CONVERSATION_MIME_TYPE,
  buildReplayPromptFromHistory,
  createReplayPromptBuilder,
  type SessionHistoryInput,
} from '@lody/shared';

describe('buildReplayPromptFromHistory', () => {
  it('should exclude the specified history entry', () => {
    const history: SessionHistoryInput[] = [
      {
        id: '1',
        role: 'user',
        timestamp: '2024-01-01T00:00:00Z',
        fileDiff: [],
        items: [{ type: 'text', text: 'First message' }],
      },
      {
        id: '2',
        role: 'user',
        timestamp: '2024-01-01T00:01:00Z',
        fileDiff: [],
        items: [{ type: 'text', text: 'Second message - should be excluded' }],
      },
    ];

    const result = buildReplayPromptFromHistory({
      history,
      excludeTurnId: '2',
    });

    expect(result.promptText).toContain('First message');
    expect(result.promptText).not.toContain('Second message - should be excluded');
    expect(result.stats.messagesIncluded).toBe(1);
  });

  it.each(['resume', 'agent_switch'] as const)(
    'points a %s replay to the forked history and ignores other files',
    (mode) => {
      const uploaded = {
        type: 'file' as const,
        fileId: '0123456789abcdef',
        fileName: 'Synthetic source.md',
        mimeType: FORKED_CONVERSATION_MIME_TYPE,
        sizeBytes: 12,
        sha256: 'a'.repeat(64),
        transport: 'r2' as const,
      };
      const history: SessionHistoryInput[] = [
        {
          id: '1',
          role: 'user',
          timestamp: '2024-01-01T00:00:00Z',
          fileDiff: [],
          items: [
            uploaded,
            { ...uploaded, fileName: 'notes.md', mimeType: 'text/markdown' },
            {
              type: 'local_attachment',
              kind: 'file',
              machineId: 'machine-1',
              path: '/tmp/other/Local source.md',
              fileName: 'Local source.md',
              mimeType: FORKED_CONVERSATION_MIME_TYPE,
              sizeBytes: 12,
            },
            { type: 'text', text: 'Continue' },
          ],
        },
      ];

      const { promptText } = buildReplayPromptFromHistory({ history, mode });

      expect(promptText).toContain('forked from: .lody/attachments/01234567-Synthetic source.md]');
      expect(promptText).toContain('forked from: /tmp/other/Local source.md]');
      expect(promptText).not.toContain('notes.md');
    }
  );

  it('should exclude the assistant entry owned by the specified user turn', () => {
    const history: SessionHistoryInput[] = [
      {
        id: '1',
        role: 'user',
        timestamp: '2024-01-01T00:00:00Z',
        fileDiff: [],
        items: [{ type: 'text', text: 'Earlier request' }],
      },
      {
        id: 'assistant:1',
        role: 'assistant',
        timestamp: '2024-01-01T00:00:01Z',
        fileDiff: [],
        items: [{ type: 'text', text: 'Earlier answer' }],
      },
      {
        id: '2',
        role: 'user',
        timestamp: '2024-01-01T00:01:00Z',
        fileDiff: [],
        items: [{ type: 'text', text: 'Current request' }],
      },
      {
        id: 'assistant:2',
        role: 'assistant',
        timestamp: '2024-01-01T00:01:01Z',
        fileDiff: [],
        items: [{ type: 'text', text: 'Stale current answer' }],
      },
    ];

    const result = buildReplayPromptFromHistory({ history, excludeTurnId: '2' });

    expect(result.promptText).toContain('Earlier request');
    expect(result.promptText).toContain('Earlier answer');
    expect(result.promptText).not.toContain('Current request');
    expect(result.promptText).not.toContain('Stale current answer');
    expect(result.stats.messagesIncluded).toBe(2);
  });

  it('should preserve tool content text when terminal is omitted (Pass B)', () => {
    // Create history that exceeds budget to trigger Pass B
    const largeOutput = 'output '.repeat(10000);
    const history: SessionHistoryInput[] = [
      {
        id: '1',
        role: 'assistant',
        timestamp: '2024-01-01T00:00:00Z',
        fileDiff: [],
        items: [
          {
            type: 'tool_call',
            toolCallId: 'tc1',
            status: 'completed',
            kind: 'other',
            content: [
              { type: 'terminal_output', output: largeOutput },
              {
                type: 'content',
                content: { type: 'text', text: 'Important tool result text' },
              },
            ],
          },
        ],
      },
    ];

    const result = buildReplayPromptFromHistory({
      history,
      maxChars: 1000,
    });

    // Terminal should be omitted
    expect(result.stats.terminalOmitted).toBe(true);
    expect(result.promptText).not.toContain('[Terminal Output]');
    // But content text should still be preserved
    expect(result.promptText).toContain('Important tool result text');
  });

  it('should preserve both diff and content when terminal is omitted (Pass B)', () => {
    // Create history with multiple content types that exceeds budget
    const largeOutput = 'output '.repeat(10000);
    const history: SessionHistoryInput[] = [
      {
        id: '1',
        role: 'user',
        timestamp: '2024-01-01T00:00:00Z',
        fileDiff: [],
        items: [{ type: 'text', text: 'Make changes' }],
      },
      {
        id: '2',
        role: 'assistant',
        timestamp: '2024-01-01T00:01:00Z',
        fileDiff: [],
        items: [
          {
            type: 'tool_call',
            toolCallId: 'tc1',
            status: 'completed',
            kind: 'edit',
            title: 'Edit File',
            content: [
              { type: 'terminal_command', command: 'git', args: ['diff'] },
              { type: 'terminal_output', output: largeOutput },
              { type: 'diff', path: 'src/app.ts', newText: 'new code' },
            ],
          },
        ],
      },
    ];

    const result = buildReplayPromptFromHistory({
      history,
      maxChars: 1000,
    });

    // Terminal content should be omitted
    expect(result.stats.terminalOmitted).toBe(true);
    expect(result.promptText).not.toContain('[Terminal Output]');
    expect(result.promptText).not.toContain('[Command]');
    // But non-terminal content should be preserved
    expect(result.promptText).toContain('[Tool: Edit File]');
    expect(result.promptText).toContain('[Diff: src/app.ts]');
    // Files referenced should still work
    expect(result.promptText).toContain('Edit:');
    expect(result.promptText).toContain('src/app.ts');
  });

  it('should preserve diff content even in Pass C (thinking omitted)', () => {
    // Create history that exceeds budget even without terminal, triggering Pass C
    const largeThinking = 'thinking '.repeat(5000);
    const history: SessionHistoryInput[] = [
      {
        id: '1',
        role: 'user',
        timestamp: '2024-01-01T00:00:00Z',
        fileDiff: [],
        items: [{ type: 'text', text: 'Edit file' }],
      },
      {
        id: '2',
        role: 'assistant',
        timestamp: '2024-01-01T00:01:00Z',
        fileDiff: [],
        items: [
          { type: 'thought', text: largeThinking },
          {
            type: 'tool_call',
            toolCallId: 'tc1',
            status: 'completed',
            kind: 'edit',
            content: [{ type: 'diff', path: 'critical-file.ts', newText: 'changes' }],
          },
        ],
      },
    ];

    const result = buildReplayPromptFromHistory({
      history,
      maxChars: 1000,
    });

    // Both terminal and thinking should be omitted
    expect(result.stats.terminalOmitted).toBe(true);
    expect(result.stats.thinkingOmitted).toBe(true);
    expect(result.promptText).not.toContain('<thinking>');
    // But diff should still be preserved
    expect(result.promptText).toContain('[Diff: critical-file.ts]');
  });

  it('should truncate history when budget is still exceeded (Pass D)', () => {
    // Create history that exceeds budget even without terminal and thinking
    const history: SessionHistoryInput[] = [];
    for (let i = 0; i < 100; i++) {
      history.push({
        id: `${i}`,
        role: i % 2 === 0 ? 'user' : 'assistant',
        timestamp: new Date(Date.now() + i * 1000).toISOString(),
        fileDiff: [],
        items: [{ type: 'text', text: 'a'.repeat(500) }],
      });
    }

    const result = buildReplayPromptFromHistory({
      history,
      maxChars: 5000,
    });

    expect(result.stats.truncated).toBe(true);
    expect(result.promptText.length).toBeLessThanOrEqual(5000);
    expect(result.promptText).toContain('[Earlier context truncated]');
    expect(result.noticeMeta.truncated).toBe(true);
  });

  it('should skip system role messages in replay', () => {
    const history: SessionHistoryInput[] = [
      {
        id: '1',
        role: 'user',
        timestamp: '2024-01-01T00:00:00Z',
        fileDiff: [],
        items: [{ type: 'text', text: 'Hello' }],
      },
      {
        id: '2',
        role: 'system',
        timestamp: '2024-01-01T00:00:30Z',
        fileDiff: [],
        items: [
          {
            type: 'system_notice',
            name: 'resume_from_external_chat_history',
          },
        ],
      },
      {
        id: '3',
        role: 'assistant',
        timestamp: '2024-01-01T00:01:00Z',
        fileDiff: [],
        items: [{ type: 'text', text: 'Hi there!' }],
      },
    ];

    const result = buildReplayPromptFromHistory({ history });

    expect(result.promptText).not.toContain('system_notice');
    expect(result.promptText).not.toContain('resume_from_external_chat_history');
    expect(result.stats.messagesIncluded).toBe(2);
  });

  it('should redact sensitive tokens from terminal output', () => {
    const history: SessionHistoryInput[] = [
      {
        id: '1',
        role: 'assistant',
        timestamp: '2024-01-01T00:00:00Z',
        fileDiff: [],
        items: [
          {
            type: 'tool_call',
            toolCallId: 'tc1',
            status: 'completed',
            kind: 'execute',
            content: [
              {
                type: 'terminal_output',
                output:
                  'Using token ghp_1234567890abcdefghijklmnopqrst and Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
              },
            ],
          },
        ],
      },
    ];

    const result = buildReplayPromptFromHistory({ history });

    expect(result.promptText).not.toContain('ghp_1234567890abcdefghijklmnopqrst');
    expect(result.promptText).toContain('ghp_***');
    expect(result.promptText).not.toContain('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9');
    expect(result.promptText).toContain('Bearer ***');
  });

  it('should redact OpenAI API keys and URL auth', () => {
    const history: SessionHistoryInput[] = [
      {
        id: '1',
        role: 'assistant',
        timestamp: '2024-01-01T00:00:00Z',
        fileDiff: [],
        items: [
          {
            type: 'tool_call',
            toolCallId: 'tc1',
            status: 'completed',
            kind: 'execute',
            content: [
              {
                type: 'terminal_output',
                output:
                  'API key: sk-1234567890abcdefghijklmnop and url https://user:password@api.example.com',
              },
            ],
          },
        ],
      },
    ];

    const result = buildReplayPromptFromHistory({ history });

    expect(result.promptText).not.toContain('sk-1234567890abcdefghijklmnop');
    expect(result.promptText).toContain('sk-***');
    expect(result.promptText).not.toContain('user:password');
    expect(result.promptText).toContain('https://***@');
  });

  describe('agent_switch mode', () => {
    const msg = (
      id: string,
      role: 'user' | 'assistant',
      text: string,
      idx = 0
    ): SessionHistoryInput => ({
      id,
      role,
      timestamp: `2026-10-01T00:${String(idx).padStart(2, '0')}:00Z`,
      fileDiff: [],
      items: [{ type: 'text', text }],
    });

    const switchBoundary: SessionHistoryInput = {
      id: 'agent-switched:u-switch',
      role: 'system',
      timestamp: '2026-10-01T00:01:00Z',
      fileDiff: [],
      items: [
        {
          type: 'system_notice',
          name: 'agent_switched',
          meta: { toCliType: 'builtin', toAgentType: 'claude' },
        },
      ],
    };

    it('strips thought blocks, preserves proposed plans, escapes leading slashes, and emits factual metadata only', () => {
      const history: SessionHistoryInput[] = [
        {
          id: 'u-1',
          role: 'user',
          timestamp: '2026-10-01T00:00:00Z',
          fileDiff: [],
          items: [{ type: 'text', text: '/plan fix the auth timeout' }],
        },
        {
          id: 'a-1',
          role: 'assistant',
          timestamp: '2026-10-01T00:01:00Z',
          fileDiff: [],
          items: [
            { type: 'thought', text: 'internal secret chain of thought should never leak' },
            {
              type: 'proposed_plan',
              turnId: 'a-1',
              markdown: '1. Inspect session timeout\n2. Keep retry bounded',
              status: 'pending',
              isLatest: true,
            },
            { type: 'text', text: 'Proposed plan ready.' },
          ],
        },
      ];

      const result = buildReplayPromptFromHistory({
        history,
        mode: 'agent_switch',
        sessionId: 'sess-switch-1',
      });

      expect(result.promptText).not.toContain('internal secret chain of thought');
      expect(result.promptText).toContain('/\u2060plan fix the auth timeout');
      expect(result.promptText).toContain('[Proposed Plan]');
      expect(result.promptText).toContain('1. Inspect session timeout');
      expect(result.stats.thinkingOmitted).toBe(true);
      expect(result.stats.messagesIncluded).toBe(2);
      expect(result.stats.messagesOmitted).toBe(0);
    });

    it('keeps the first user turn and newest tail under tight budgets while reporting factual omitted turns', () => {
      const history: SessionHistoryInput[] = Array.from({ length: 12 }, (_, idx) => ({
        id: `m-${idx}`,
        role: idx % 2 === 0 ? ('user' as const) : ('assistant' as const),
        timestamp: `2026-10-01T00:0${idx}:00Z`,
        fileDiff: [],
        items: [
          {
            type: 'text',
            text: `turn-${idx} ` + 'x'.repeat(240),
          },
        ],
      }));

      const result = buildReplayPromptFromHistory({
        history,
        mode: 'agent_switch',
        sessionId: 'sess-budget-1',
        maxChars: 1_500,
      });

      expect(result.promptText.length).toBeLessThanOrEqual(1_500);
      expect(result.promptText).toContain('turn-0 ');
      expect(result.promptText).toContain('turn-11 ');
      expect(result.stats.truncated).toBe(true);
      expect(result.stats.messagesOmitted).toBeGreaterThan(0);
      expect(result.promptText).toContain('sess-budget-1');
    });

    it('returns empty promptText when no eligible history turns exist', () => {
      const result = buildReplayPromptFromHistory({
        history: [
          {
            id: 'sys-1',
            role: 'system',
            timestamp: '2026-10-01T00:00:00Z',
            fileDiff: [],
            items: [{ type: 'system_notice', name: 'agent_switched' }],
          },
        ],
        mode: 'agent_switch',
        sessionId: 'sess-empty-switch',
      });

      expect(result.promptText).toBe('');
      expect(result.stats.messagesIncluded).toBe(0);
      expect(result.stats.messagesOmitted).toBe(0);
    });

    it('omits raw command arguments, terminal output, and tool bodies while preserving structured headers and prose', () => {
      const result = buildReplayPromptFromHistory({
        mode: 'agent_switch',
        sessionId: 'sess-structural-guard',
        history: [
          {
            id: 'u-1',
            role: 'user',
            timestamp: '2026-10-01T00:00:00Z',
            fileDiff: [],
            items: [
              {
                type: 'text',
                text: 'Check auth header config in src/auth.ts',
              },
            ],
          },
          {
            id: 'a-1',
            role: 'assistant',
            timestamp: '2026-10-01T00:01:00Z',
            fileDiff: [],
            items: [
              {
                type: 'tool_call',
                toolCallId: 'tc-exec',
                status: 'completed',
                kind: 'execute',
                toolName: 'exec_shell',
                title: 'curl -H "X-Internal-Key: RAW_TITLE_ARG_999" https://internal.example',
                locations: [{ path: 'src/auth.ts' }],
                content: [
                  {
                    type: 'terminal_command',
                    command: 'curl',
                    args: ['-H', 'RAW_COMMAND_ARG_987'],
                  },
                  {
                    type: 'terminal_output',
                    output: 'RAW_TERMINAL_STDOUT_XYZ',
                  },
                  {
                    type: 'content',
                    content: { type: 'text', text: 'RAW_TOOL_TEXT_BODY_VALUE' },
                  },
                  {
                    type: 'diff',
                    path: 'src/diff-target.ts',
                    newText: 'updated',
                  },
                ],
              },
              {
                type: 'text',
                text: 'Updated auth config in src/auth.ts.',
              },
            ],
          },
        ],
      });

      expect(result.promptText).not.toContain('RAW_TITLE_ARG_999');
      expect(result.promptText).not.toContain('RAW_COMMAND_ARG_987');
      expect(result.promptText).not.toContain('RAW_TERMINAL_STDOUT_XYZ');
      expect(result.promptText).not.toContain('RAW_TOOL_TEXT_BODY_VALUE');
      expect(result.promptText).toContain('Check auth header config in src/auth.ts');
      expect(result.promptText).toContain('Updated auth config in src/auth.ts.');
      expect(result.promptText).toContain('[Tool: exec_shell]');
      expect(result.promptText).toContain('[Diff: src/diff-target.ts]');
      expect(result.promptText).toContain('Edit: src/diff-target.ts');
      expect(result.promptText).toContain('Other: src/auth.ts');
      expect(result.stats.terminalOmitted).toBe(true);
      expect(result.stats.terminalTailApplied).toBe(false);
    });

    it('freezes the replay prefix strictly before excludeTurnId', () => {
      const result = buildReplayPromptFromHistory({
        mode: 'agent_switch',
        excludeTurnId: 'u-2',
        history: [
          {
            id: 'u-1',
            role: 'user',
            timestamp: '2026-10-01T00:00:00Z',
            fileDiff: [],
            items: [{ type: 'text', text: 'initial goal' }],
          },
          {
            id: 'u-2',
            role: 'user',
            timestamp: '2026-10-01T00:01:00Z',
            fileDiff: [],
            items: [{ type: 'text', text: 'switch turn prompt' }],
          },
          {
            id: 'u-3',
            role: 'user',
            timestamp: '2026-10-01T00:02:00Z',
            fileDiff: [],
            items: [{ type: 'text', text: 'concurrent queued turn after switch' }],
          },
        ],
      });

      expect(result.promptText).toContain('initial goal');
      expect(result.promptText).not.toContain('switch turn prompt');
      expect(result.promptText).not.toContain('concurrent queued turn after switch');
      expect(result.stats.messagesIncluded).toBe(1);
    });

    it('bounds Files Referenced footer and prioritizes edit paths when collected paths exceed retention limits', () => {
      const otherLocations = Array.from({ length: 320 }, (_, idx) => ({
        path: `src/modules/feature-${idx}/very/long/component-path-${idx}.ts`,
      }));
      const result = buildReplayPromptFromHistory({
        mode: 'agent_switch',
        sessionId: 'sess-many-files',
        maxChars: 3_000,
        history: [
          {
            id: 'u-1',
            role: 'user',
            timestamp: '2026-10-01T00:00:00Z',
            fileDiff: [],
            items: [{ type: 'text', text: 'FIRST_GOAL_ANCHOR: refactor module paths' }],
          },
          {
            id: 'a-1',
            role: 'assistant',
            timestamp: '2026-10-01T00:01:00Z',
            fileDiff: [],
            items: [
              {
                type: 'tool_call',
                toolCallId: 'tc-many-other',
                status: 'completed',
                kind: 'other',
                title: 'Inspect modules',
                locations: otherLocations,
              },
              {
                type: 'tool_call',
                toolCallId: 'tc-priority-edit',
                status: 'completed',
                kind: 'edit',
                locations: [{ path: 'src/priority-edited-file.ts' }],
              },
              { type: 'text', text: 'LATEST_TURN_SUMMARY: completed module updates.' },
            ],
          },
        ],
      });

      expect(result.promptText.length).toBeLessThanOrEqual(3_000);
      expect(result.promptText).toContain('FIRST_GOAL_ANCHOR');
      expect(result.promptText).toContain('LATEST_TURN_SUMMARY');
      expect(result.promptText).toContain('Edit: src/priority-edited-file.ts');
      expect(result.promptText).toContain('more files omitted');
      expect(result.stats.pathsCount).toBe(321);
      expect(result.stats.truncated).toBe(true);
      expect(result.noticeMeta.truncated).toBe(true);
    });

    it('reports omitted turns and truncation accurately when tool evidence is clipped or zero-budgeted', () => {
      const zeroBudgetResult = buildReplayPromptFromHistory({
        mode: 'agent_switch',
        toolEvidenceMaxChars: 0,
        history: [
          {
            id: 'a-tool-only',
            role: 'assistant',
            timestamp: '2026-10-01T00:01:00Z',
            fileDiff: [],
            items: [
              {
                type: 'tool_call',
                toolCallId: 'tc-1',
                status: 'completed',
                kind: 'read',
                title: 'Read config',
                locations: [{ path: 'src/config.ts' }],
              },
            ],
          },
        ],
      });

      expect(zeroBudgetResult.promptText).toBe('');
      expect(zeroBudgetResult.stats.messagesIncluded).toBe(0);
      expect(zeroBudgetResult.stats.messagesOmitted).toBe(1);
      expect(zeroBudgetResult.stats.truncated).toBe(true);
      expect(zeroBudgetResult.noticeMeta.truncated).toBe(true);

      const clippedToolResult = buildReplayPromptFromHistory({
        mode: 'agent_switch',
        toolEvidenceMaxChars: 20,
        history: [
          {
            id: 'u-1',
            role: 'user',
            timestamp: '2026-10-01T00:00:00Z',
            fileDiff: [],
            items: [{ type: 'text', text: 'Inspect files' }],
          },
          {
            id: 'a-1',
            role: 'assistant',
            timestamp: '2026-10-01T00:01:00Z',
            fileDiff: [],
            items: [
              {
                type: 'tool_call',
                toolCallId: 'tc-long',
                status: 'completed',
                kind: 'read',
                toolName: 'read_file',
                content: [
                  {
                    type: 'diff',
                    path: 'src/very/long/nested/directory/component-name.ts',
                    newText: 'updated',
                  },
                ],
              },
              { type: 'text', text: 'Done reading.' },
            ],
          },
        ],
      });

      expect(clippedToolResult.stats.messagesIncluded).toBe(2);
      expect(clippedToolResult.stats.truncated).toBe(true);
      expect(clippedToolResult.noticeMeta.truncated).toBe(true);
    });

    it('matches anchored first user turn by seq and returns empty when maxChars cannot fit wrapper overhead', () => {
      const tiny = buildReplayPromptFromHistory({
        mode: 'agent_switch',
        sessionId: 'sess-tiny',
        maxChars: 25,
        history: [
          {
            id: 'u-1',
            role: 'user',
            timestamp: '2026-10-01T00:00:00Z',
            fileDiff: [],
            items: [{ type: 'text', text: 'First turn' }],
          },
        ],
      });
      expect(tiny.promptText).toBe('');
      expect(tiny.stats.messagesIncluded).toBe(0);
      expect(tiny.stats.messagesOmitted).toBe(1);
      expect(tiny.stats.truncated).toBe(true);

      const dupResult = buildReplayPromptFromHistory({
        mode: 'agent_switch',
        sessionId: 'sess-dup-seq',
        maxChars: 900,
        history: [
          msg('u-1', 'user', 'continue ' + 'a'.repeat(160), 0),
          msg('a-1', 'assistant', 'step-1 ' + 'b'.repeat(240), 1),
          msg('u-2', 'user', 'continue ' + 'a'.repeat(160), 2),
          msg('a-2', 'assistant', 'final-step', 3),
        ],
      });
      expect(dupResult.stats.messagesIncluded).toBe(3);
      expect(dupResult.stats.messagesOmitted).toBe(1);
      expect(dupResult.promptText).not.toContain('step-1');
      expect(dupResult.promptText).toContain('continue ');
      expect(dupResult.promptText).toContain('final-step');
      expect(dupResult.promptText.indexOf('[User]')).toBeLessThan(
        dupResult.promptText.indexOf('final-step')
      );
      expect(dupResult.promptText.indexOf('omitted')).toBeGreaterThan(
        dupResult.promptText.indexOf('continue ')
      );
      expect(dupResult.promptText.indexOf('omitted')).toBeLessThan(
        dupResult.promptText.indexOf('final-step')
      );
    });

    it('upgrades default resume replay across an agent_switched boundary and matches agent_switch output across >256 messages', () => {
      const result = buildReplayPromptFromHistory({
        excludeTurnId: 'u-3',
        history: [
          msg('u-1', 'user', 'Inspect database connectivity', 0),
          {
            id: 'assistant:u-1',
            role: 'assistant',
            timestamp: '2026-10-01T00:00:05Z',
            fileDiff: [],
            items: [
              { type: 'thought', text: 'PROVIDER_A_INTERNAL_THOUGHT' },
              {
                type: 'tool_call',
                toolCallId: 'tc-a1',
                status: 'completed',
                kind: 'execute',
                title: 'env-dump TITLE_RAW_A',
                content: [
                  { type: 'terminal_command', command: 'psql', args: ['CMD_ARG_RAW_A'] },
                  { type: 'terminal_output', output: 'TERMINAL_STDOUT_RAW_A' },
                  { type: 'content', content: { type: 'text', text: 'TOOL_TEXT_BODY_RAW_A' } },
                ],
              },
              { type: 'text', text: 'Provider A checked DB health.' },
            ],
          },
          switchBoundary,
          msg('u-2', 'user', 'Continue with Provider B', 2),
          msg('u-3', 'user', 'Resume failed follow-up turn', 3),
        ],
      });

      expect(result.promptText).not.toContain('PROVIDER_A_INTERNAL_THOUGHT');
      expect(result.promptText).not.toContain('TITLE_RAW_A');
      expect(result.promptText).not.toContain('CMD_ARG_RAW_A');
      expect(result.promptText).not.toContain('TERMINAL_STDOUT_RAW_A');
      expect(result.promptText).not.toContain('TOOL_TEXT_BODY_RAW_A');
      expect(result.promptText).toContain('Inspect database connectivity');
      expect(result.promptText).toContain('Provider A checked DB health.');
      expect(result.promptText).toContain('Continue with Provider B');
      expect(result.stats.thinkingOmitted).toBe(true);
      expect(result.stats.terminalOmitted).toBe(true);
      expect('messagesOmitted' in result.stats).toBe(false);

      const preSwitchHistory: SessionHistoryInput[] = [
        {
          id: 'u-early',
          role: 'user',
          timestamp: '2026-10-01T00:00:00Z',
          fileDiff: [],
          items: [
            { type: 'text', text: 'EARLY_ANCHOR' },
            {
              type: 'tool_call',
              toolCallId: 'tc-early',
              kind: 'read',
              toolName: 'Read',
              status: 'completed',
              locations: [{ path: '/tmp/early-spec.ts' }],
              content: [],
            },
          ],
        },
        msg('u-evicted-big', 'user', `EVICTED_HEAD\n${'x '.repeat(35_000)}\nEVICTED_TAIL`),
      ];
      for (let idx = 0; idx < 265; idx += 1) {
        preSwitchHistory.push(
          msg(`u-fill-${idx}`, idx % 2 === 0 ? 'assistant' : 'user', `Turn ${idx}`)
        );
      }
      const fullHistory: SessionHistoryInput[] = [
        ...preSwitchHistory,
        switchBoundary,
        msg('u-after-1', 'assistant', 'Post-switch response'),
        msg('u-next', 'user', 'Next turn'),
      ];

      const switchRes = buildReplayPromptFromHistory({
        mode: 'agent_switch',
        excludeTurnId: 'u-next',
        history: fullHistory,
      });
      const resumeRes = buildReplayPromptFromHistory({
        excludeTurnId: 'u-next',
        history: fullHistory,
      });

      expect(resumeRes.promptText).toBe(switchRes.promptText);
      expect(resumeRes.stats.pathsCount).toBe(switchRes.stats.pathsCount);
      expect(resumeRes.stats.messagesIncluded).toBe(switchRes.stats.messagesIncluded);
      expect(resumeRes.stats.truncated).toBe(switchRes.stats.truncated);
      expect(resumeRes.stats.terminalOmitted).toBe(switchRes.stats.terminalOmitted);
      expect(resumeRes.promptText).toContain('EARLY_ANCHOR');
      expect(resumeRes.promptText).toContain('/tmp/early-spec.ts');
      expect(resumeRes.promptText).not.toContain('EVICTED_HEAD');
    });

    it('bounds streaming resume memory on large terminal histories and counts anchored first turn in retention budget', () => {
      const resumeOnlyBuilder = createReplayPromptBuilder();
      const switchedBuilder = createReplayPromptBuilder();
      const bigTerminal = `TERM_PAYLOAD_${'T'.repeat(120_000)}`;
      for (let idx = 0; idx < 128; idx += 1) {
        const turn: SessionHistoryInput = {
          id: `term-${idx}`,
          role: 'assistant',
          timestamp: '2026-10-01T00:00:00Z',
          fileDiff: [],
          items: [
            { type: 'text', text: `Step ${idx}` },
            {
              type: 'tool_call',
              toolCallId: `tc-term-${idx}`,
              kind: 'execute',
              toolName: 'Bash',
              status: 'completed',
              content: [{ type: 'terminal_output', output: bigTerminal }],
            },
          ],
        };
        resumeOnlyBuilder.add(turn);
        switchedBuilder.add(turn);
      }

      const normalResume = resumeOnlyBuilder.finish();
      expect(normalResume.stats.usedChars).toBeLessThanOrEqual(100_000);
      expect(normalResume.stats.terminalOmitted).toBe(true);
      expect(normalResume.promptText).toContain('Step 0');
      expect(normalResume.promptText).toContain('Step 127');

      switchedBuilder.add(switchBoundary);
      switchedBuilder.add(msg('u-post-term', 'user', 'Follow up'));
      const switchedResume = switchedBuilder.finish();
      expect(switchedResume.stats.terminalOmitted).toBe(true);
      expect(switchedResume.promptText).not.toContain('TERM_PAYLOAD_');
      expect(switchedResume.promptText).toContain('Step 127');
      expect(switchedResume.promptText).toContain('Follow up');

      const builderWithHeavyAnchor = createReplayPromptBuilder({
        mode: 'agent_switch',
        maxChars: 1_500,
      });
      builderWithHeavyAnchor.add(msg('u-anchor', 'user', `ANCHOR_HEAD ${'a'.repeat(11_000)}`));
      for (let idx = 1; idx <= 16; idx += 1) {
        builderWithHeavyAnchor.add(
          msg(`a-fill-${idx}`, 'assistant', `MSG_${idx} ${'b'.repeat(5_000)}`)
        );
      }
      builderWithHeavyAnchor.add(msg('a-tail-1', 'assistant', 'TAIL_MSG_1'));
      builderWithHeavyAnchor.add(msg('a-tail-2', 'assistant', 'TAIL_MSG_2'));
      const budgeted = builderWithHeavyAnchor.finish();
      expect(budgeted.promptText.length).toBeLessThanOrEqual(1_500);
      expect(budgeted.promptText).toContain('ANCHOR_HEAD');
      expect(budgeted.promptText).toContain('TAIL_MSG_1');
      expect(budgeted.promptText).toContain('TAIL_MSG_2');
      expect(budgeted.promptText).not.toContain('MSG_1 ');
      expect(budgeted.stats.messagesOmitted).toBeGreaterThanOrEqual(16);
    });
  });
});
