import { describe, it, expect } from 'vitest';
import {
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

    const runBothCrossProviderModes = (
      preSwitch: SessionHistoryInput[],
      excludeTurnId = 'u-switch'
    ) => {
      const history: SessionHistoryInput[] = [
        ...preSwitch,
        switchBoundary,
        msg(excludeTurnId, 'user', 'Next turn', 59),
      ];
      return [
        buildReplayPromptFromHistory({ mode: 'agent_switch', excludeTurnId, history }),
        buildReplayPromptFromHistory({ excludeTurnId, history }),
      ] as const;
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

    it('omits raw command arguments, terminal output, and tool bodies while redacting prose across providers', () => {
      const result = buildReplayPromptFromHistory({
        mode: 'agent_switch',
        sessionId: 'sess-secret-guard',
        history: [
          {
            id: 'u-1',
            role: 'user',
            timestamp: '2026-10-01T00:00:00Z',
            fileDiff: [],
            items: [
              {
                type: 'text',
                text: 'Check auth header Bearer secret-user-token-0123456789012345',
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
                toolCallId: 'tc-secret',
                status: 'completed',
                kind: 'execute',
                toolName: 'exec-sk-1234567890abcdefghijklmnop',
                title: 'curl -H "X-Internal-Key: CUSTOM_TITLE_SECRET_999" https://internal.example',
                locations: [{ path: 'src/auth-sk-1234567890abcdefghijklmnop.ts' }],
                content: [
                  {
                    type: 'terminal_command',
                    command: 'curl',
                    args: ['-H', 'Authorization: Bearer raw-cmd-secret-9876543210987654'],
                  },
                  {
                    type: 'terminal_output',
                    output: 'STDOUT_SECRET_TOKEN_VALUE_XYZ',
                  },
                  {
                    type: 'content',
                    content: { type: 'text', text: 'RAW_TOOL_TEXT_BODY_SECRET' },
                  },
                  {
                    type: 'diff',
                    path: 'src/diff-ghp_1234567890abcdefghijklmnopqrst.ts',
                    newText: 'updated',
                  },
                ],
              },
              {
                type: 'text',
                text: 'Updated auth with sk-1234567890abcdefghijklmnop and ghp_1234567890abcdefghijklmnopqrst in src/auth.ts.',
              },
            ],
          },
        ],
      });

      expect(result.promptText).not.toContain('secret-user-token-0123456789012345');
      expect(result.promptText).not.toContain('CUSTOM_TITLE_SECRET_999');
      expect(result.promptText).not.toContain('raw-cmd-secret-9876543210987654');
      expect(result.promptText).not.toContain('STDOUT_SECRET_TOKEN_VALUE_XYZ');
      expect(result.promptText).not.toContain('RAW_TOOL_TEXT_BODY_SECRET');
      expect(result.promptText).not.toContain('ghp_1234567890abcdefghijklmnopqrst');
      expect(result.promptText).not.toContain('sk-1234567890abcdefghijklmnop');
      expect(result.promptText).toContain('Bearer ***');
      expect(result.promptText).toContain('ghp_***');
      expect(result.promptText).toContain('sk-***');
      expect(result.promptText).toContain('[Tool: exec-sk-***]');
      expect(result.promptText).toContain('[Diff: src/diff-ghp_***.ts]');
      expect(result.promptText).toContain('Edit: src/diff-ghp_***.ts');
      expect(result.promptText).toContain('Other: src/auth-sk-***.ts');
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

    it('bounds Files Referenced footer so many touched paths never starve conversation budget', () => {
      const locations = Array.from({ length: 200 }, (_, idx) => ({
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
                toolCallId: 'tc-many',
                status: 'completed',
                kind: 'edit',
                title: 'Batch edit modules',
                locations,
              },
              { type: 'text', text: 'LATEST_TURN_SUMMARY: completed module updates.' },
            ],
          },
        ],
      });

      expect(result.promptText.length).toBeLessThanOrEqual(3_000);
      expect(result.promptText).toContain('FIRST_GOAL_ANCHOR');
      expect(result.promptText).toContain('LATEST_TURN_SUMMARY');
      expect(result.promptText).toContain('more files omitted');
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
                title: 'Read secret config',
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

    it('redacts database and non-http credentialed URIs, tokens, and private keys in free text while preserving @ path segments', () => {
      const privateKey = [
        '-----BEGIN OPENSSH PRIVATE KEY-----',
        'b3BlbnNzaC1rZXktdjEAAAAABG5vbmU=',
        '-----END OPENSSH PRIVATE KEY-----',
      ].join('\n');
      const result = buildReplayPromptFromHistory({
        mode: 'agent_switch',
        sessionId: 'sess-uri-secrets',
        history: [
          msg(
            'u-1',
            'user',
            [
              'DB=postgresql://dbuser:Sup3rS3cretPw@db.internal:5432/app',
              'MONGO=mongodb+srv://muser:MongoPass99@cluster0.example.net/prod',
              'REDIS=redis://:RedisAuthPass@cache.internal:6379/0',
              'BASIC=Basic dXNlcjpzZWNyZXRwYXNzd29yZA==',
              'OPENAI=sk-proj-1234567890abcdefghijklmnop',
              'AWS=AKIA1234567890ABCDEF',
              'NPM=https://registry.npmjs.org/@scope/pkg-name',
              privateKey,
            ].join('\n')
          ),
        ],
      });

      expect(result.promptText).not.toContain('Sup3rS3cretPw');
      expect(result.promptText).not.toContain('MongoPass99');
      expect(result.promptText).not.toContain('RedisAuthPass');
      expect(result.promptText).not.toContain('dXNlcjpzZWNyZXRwYXNzd29yZA==');
      expect(result.promptText).not.toContain('1234567890abcdefghijklmnop');
      expect(result.promptText).not.toContain('AKIA1234567890ABCDEF');
      expect(result.promptText).not.toContain('b3BlbnNzaC1rZXktdjE=');
      expect(result.promptText).toContain('postgresql://***@db.internal:5432/app');
      expect(result.promptText).toContain('mongodb+srv://***@cluster0.example.net/prod');
      expect(result.promptText).toContain('redis://***@cache.internal:6379/0');
      expect(result.promptText).toContain('Basic ***');
      expect(result.promptText).toContain('sk-***');
      expect(result.promptText).toContain('AKIA***');
      expect(result.promptText).toContain('[REDACTED PRIVATE KEY]');
      expect(result.promptText).toContain('https://registry.npmjs.org/@scope/pkg-name');
    });

    it('upgrades default resume replay to sanitized output when history contains an agent_switched boundary', () => {
      const result = buildReplayPromptFromHistory({
        excludeTurnId: 'u-3',
        history: [
          msg('u-1', 'user', 'Connect to postgresql://ops:DbPass999@db.local/app', 0),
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
                title: 'env-dump TITLE_SECRET_A',
                content: [
                  {
                    type: 'terminal_command',
                    command: 'psql',
                    args: ['CMD_ARG_SECRET_A'],
                  },
                  {
                    type: 'terminal_output',
                    output: 'TERMINAL_STDOUT_SECRET_A',
                  },
                  {
                    type: 'content',
                    content: { type: 'text', text: 'TOOL_TEXT_BODY_SECRET_A' },
                  },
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
      expect(result.promptText).not.toContain('TITLE_SECRET_A');
      expect(result.promptText).not.toContain('CMD_ARG_SECRET_A');
      expect(result.promptText).not.toContain('TERMINAL_STDOUT_SECRET_A');
      expect(result.promptText).not.toContain('TOOL_TEXT_BODY_SECRET_A');
      expect(result.promptText).not.toContain('DbPass999');
      expect(result.promptText).toContain('postgresql://***@db.local/app');
      expect(result.promptText).toContain('Provider A checked DB health.');
      expect(result.promptText).toContain('Continue with Provider B');
      expect(result.stats.thinkingOmitted).toBe(true);
      expect(result.stats.terminalOmitted).toBe(true);
      expect('messagesOmitted' in result.stats).toBe(false);
    });

    it('handles multi-line blank inputs, adversarial scheme repetitions, <=52KB full-path unclosed PEMs, and >100KB straddling PEMs', () => {
      const blankResult = buildReplayPromptFromHistory({
        mode: 'agent_switch',
        history: [msg('u-blanks', 'user', `${' \n'.repeat(32_000)}/plan`)],
      });
      expect(blankResult.promptText).toContain('/\u2060plan');

      const schemeResult = buildReplayPromptFromHistory({
        mode: 'agent_switch',
        history: [
          msg(
            'u-schemes',
            'user',
            `${'http://.'.repeat(20_000)} https://example.invalid/?sig=HIDE`
          ),
        ],
      });
      expect(schemeResult.promptText).not.toContain('HIDE');
      expect(schemeResult.stats.truncated).toBe(true);

      const fullPathUnclosedPem = `HEAD_FULL\n-----BEGIN PRIVATE KEY-----\n${'FULL_PATH_PEM_SECRET_'.repeat(1_200)}`;
      expect(fullPathUnclosedPem.length).toBeLessThan(52_000);
      for (const res of runBothCrossProviderModes([
        msg('u-full-pem', 'user', fullPathUnclosedPem),
      ])) {
        expect(res.promptText).toContain('HEAD_FULL');
        expect(res.promptText).toContain('[REDACTED PRIVATE KEY]');
        expect(res.promptText).not.toContain('FULL_PATH_PEM_SECRET_');
        expect(res.promptText).not.toContain('BEGIN PRIVATE KEY');
      }

      const pemStraddling = [
        `HEAD_MARKER ${'x'.repeat(3_000)}-----BEGIN OPENSSH PRIVATE KEY-----`,
        'SECRET_PEM_BODY_'.repeat(4_500),
        `-----END OPENSSH PRIVATE KEY-----${'y'.repeat(25_000)} TAIL_MARKER`,
      ].join('\n');
      expect(pemStraddling.length).toBeGreaterThan(100_000);
      const pemResult = buildReplayPromptFromHistory({
        mode: 'agent_switch',
        history: [msg('u-pem', 'user', pemStraddling)],
      });
      expect(pemResult.promptText).not.toContain('SECRET_PEM_BODY_');
      expect(pemResult.promptText).not.toContain('BEGIN OPENSSH PRIVATE KEY');
      expect(pemResult.promptText).not.toContain('END OPENSSH PRIVATE KEY');
      expect(pemResult.promptText).toContain('[REDACTED PRIVATE KEY]');
      expect(pemResult.promptText).toContain('HEAD_MARKER');
      expect(pemResult.promptText).toContain('TAIL_MARKER');
      expect(pemResult.stats.truncated).toBe(true);
    });

    it('strips URLs with parentheses/brackets and redacts huge unbroken credential or unclosed PEM tails on both replay paths', () => {
      const parenText = [
        'File: https://example.invalid/files/report(1).pdf?X-Amz-Signature=PAREN_AMZ_SECRET',
        'Query: https://example.invalid/obj?a=f(1)&custom_sig=PAREN_CUSTOM_SECRET#frag=PAREN_FRAG_SECRET',
        'Markdown: [dl](https://example.invalid/a(1)?sig=PAREN_MD_SECRET)',
        'Safe: https://example.invalid/files/report[2](clean).pdf',
        'Package: https://registry.npmjs.org/@scope/pkg-name',
      ].join('\n');
      for (const res of runBothCrossProviderModes([msg('u-1', 'user', parenText)])) {
        expect(res.promptText).not.toContain('PAREN_AMZ_SECRET');
        expect(res.promptText).not.toContain('PAREN_CUSTOM_SECRET');
        expect(res.promptText).not.toContain('PAREN_FRAG_SECRET');
        expect(res.promptText).not.toContain('PAREN_MD_SECRET');
        expect(res.promptText).toContain('https://example.invalid/files/report(1).pdf?***');
        expect(res.promptText).toContain('https://example.invalid/obj?***');
        expect(res.promptText).toContain('[dl](https://example.invalid/a(1)?***)');
        expect(res.promptText).toContain('https://example.invalid/files/report[2](clean).pdf');
        expect(res.promptText).toContain('https://registry.npmjs.org/@scope/pkg-name');
      }

      const hugeInputs = [
        `HEAD_TAG https://example.invalid/?custom_token=${'x'.repeat(80_000)}TAIL_SECRET`,
        `HEAD_TAG\nBearer ${'x'.repeat(80_000)}TAIL_SECRET`,
        `HEAD_TAG\nBearer${' '.repeat(60_000)}TAIL_SECRET`,
        `HEAD_TAG\nAuthorization:Bearer${' '.repeat(60_000)}TAIL_SECRET_TOKEN_0123456789ABCDEF`,
        `HEAD_TAG\n"Basic${' '.repeat(60_000)}dXNlcjpzZWNyZXRwYXNzd29yZA==`,
        `HEAD_TAG\nheader=Bearer${' '.repeat(60_000)}TAIL_SECRET_0123456789ABCDEF\nSafe follow-up line`,
        `HEAD_TAG\n-----BEGIN PRIVATE KEY-----\n${'PEM_SECRET_CHUNK_'.repeat(7_000)}`,
      ];

      for (const hugeText of hugeInputs) {
        for (const res of runBothCrossProviderModes([msg('u-huge-1', 'user', hugeText)])) {
          expect(res.promptText).not.toContain('TAIL_SECRET');
          expect(res.promptText).not.toContain('dXNlcjpzZWNyZXRwYXNzd29yZA==');
          expect(res.promptText).not.toContain('PEM_SECRET_CHUNK_');
          expect(res.promptText).not.toContain('BEGIN PRIVATE KEY');
          expect(res.promptText).toContain('HEAD_TAG');
          if (hugeText.includes('Safe follow-up line')) {
            expect(res.promptText).toContain('Safe follow-up line');
          }
          expect(res.stats.truncated).toBe(true);
        }
      }
    });

    it('redacts path-bearing credential URLs (Slack, Discord, Telegram, Teams, Feishu, deploy hooks) and provider tokens without masking documentation links', () => {
      const stripeLivePrefix = ['sk', 'live', ''].join('_');
      const stripeTestPrefix = ['sk', 'test', ''].join('_');
      const stripeRestrictedPrefix = ['rk', 'live', ''].join('_');
      const stripeWebhookPrefix = ['whsec', ''].join('_');
      const slackBotPrefix = ['xoxb', '123456789012', '123456789012', ''].join('-');
      const slackRotatePrefix = `${['xoxe', 'xoxp'].join('.')}-1-`;
      const gitlabPatPrefix = ['glpat', ''].join('-');
      const gitlabTriggerPrefix = ['glptt', ''].join('-');
      const telegramSecret = 'AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';
      const ageBody = '1QQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ';
      const awsSecret = ['wJalrXUtnFEMI', 'K7MDENG', 'bPxRfiCYEXAMPLEKEY'].join('/');
      const secretMarkers = [
        'T00000000',
        'B00000000',
        'A00000000',
        'SLACK_WEBHOOK_SECRET_111',
        'SLACK_MD_SECRET_222',
        'SLACK_GOV_SECRET_333',
        'SLACK_SCHEMELESS_SECRET_444',
        '123456789012345678',
        'DISCORD_SECRET_555',
        'TELEGRAM_SECRET_666',
        'TEAMS_SECRET_777',
        'FEISHU_SECRET_888',
        'NETLIFY_BUILD_SECRET_999',
        'VERCEL_DEPLOY_SECRET_000',
        'IFTTT_MAKER_KEY_111',
        '8f9a1b2c3d4e5f6a7b8c9d0e1f',
        'SLACK_BOT_TOKEN_999',
        'GITLAB_SECRET_TOKEN_123456',
        'STRIPE_WEBHOOK_SECRET_123456',
        'abc+def/ghi=12345678901234==',
        '51NxYzAbCdEfGhIjKlMnOpQrStUvWxYz',
        'SLACK_ROTATE_SECRET_123456',
        'GITLAB_TRIGGER_SECRET_123456',
        telegramSecret,
        ageBody,
        'RAW_HEADER_TOKEN_123456',
        'RAW_X_API_KEY_123456',
        awsSecret,
        'cfRawTokenValue1234567890',
        'raw_oauth_secret_0123456789',
      ];
      const text = [
        'Slack webhook: https://hooks.slack.com/services/T00000000/B00000000/SLACK_WEBHOOK_SECRET_111',
        'Markdown Slack: [ops](https://hooks.slack.com/services/T00000000/B00000000/SLACK_MD_SECRET_222)',
        'Slack Gov: https://hooks.slack-gov.com/workflows/T00000000/A00000000/123456/SLACK_GOV_SECRET_333?ch=ops',
        'Schemeless Slack: hooks.slack.com/services/T00000000/B00000000/SLACK_SCHEMELESS_SECRET_444',
        'Discord webhook: https://discord.com/api/webhooks/123456789012345678/DISCORD_SECRET_555',
        'Telegram bot: https://api.telegram.org/bot123456789:TELEGRAM_SECRET_666/sendMessage',
        'Teams webhook: https://acme.webhook.office.com/webhookb2/a1b2/IncomingWebhook/TEAMS_SECRET_777/c3d4',
        'Feishu webhook: https://open.feishu.cn/open-apis/bot/v2/hook/FEISHU_SECRET_888',
        'Netlify hook: https://api.netlify.com/build_hooks/NETLIFY_BUILD_SECRET_999',
        'Vercel hook: https://api.vercel.com/v1/integrations/deploy/prj_1/VERCEL_DEPLOY_SECRET_000',
        'IFTTT hook: https://maker.ifttt.com/trigger/evt/with/key/IFTTT_MAKER_KEY_111',
        'Mattermost hook: https://chat.company.example/hooks/8f9a1b2c3d4e5f6a7b8c9d0e1f',
        `Tokens: ${slackBotPrefix}SLACK_BOT_TOKEN_999 ${gitlabPatPrefix}GITLAB_SECRET_TOKEN_123456 ${stripeWebhookPrefix}STRIPE_WEBHOOK_SECRET_123456 Bearer abc+def/ghi=12345678901234==`,
        `Stripe: ${stripeLivePrefix}51NxYzAbCdEfGhIjKlMnOpQrStUvWxYz ${stripeTestPrefix}51NxYzAbCdEfGhIjKlMnOpQrStUvWxYz ${stripeRestrictedPrefix}51NxYzAbCdEfGhIjKlMnOpQrStUvWxYz`,
        `Other tokens: ${slackRotatePrefix}SLACK_ROTATE_SECRET_123456 ${gitlabTriggerPrefix}GITLAB_TRIGGER_SECRET_123456 ${['123456789', telegramSecret].join(':')} ${['AGE', 'SECRET', 'KEY', ageBody].join('-')}`,
        'Headers: Authorization: Token RAW_HEADER_TOKEN_123456 X-API-Key: RAW_X_API_KEY_123456',
        `Env: AWS_SECRET_ACCESS_KEY=${awsSecret} CLOUDFLARE_API_TOKEN="cfRawTokenValue1234567890"`,
        'Json: {"client_secret": "raw_oauth_secret_0123456789"}',
        'Code refs: OPENAI_API_KEY=$MY_LOCAL_ENV_VAR const key = process.env.STRIPE_SECRET_KEY',
        'Docs 1: https://api.slack.com/messaging/webhooks',
        'Docs 2: https://docs.github.com/en/webhooks/using-webhooks',
        'PR link: https://github.com/LodyAI/Lody/pull/3913',
        'NPM link: https://registry.npmjs.org/@scope/pkg-name',
      ].join('\n');

      for (const res of runBothCrossProviderModes([msg('u-webhooks', 'user', text)])) {
        for (const secret of secretMarkers) {
          expect(res.promptText).not.toContain(secret);
        }
        expect(res.promptText).toContain('Slack webhook: https://hooks.slack.com/***');
        expect(res.promptText).toContain('[ops](https://hooks.slack.com/***)');
        expect(res.promptText).toContain('https://hooks.slack-gov.com/***');
        expect(res.promptText).toContain('hooks.slack.com/***');
        expect(res.promptText).toContain('https://discord.com/***');
        expect(res.promptText).toContain('https://api.telegram.org/***');
        expect(res.promptText).toContain('https://acme.webhook.office.com/***');
        expect(res.promptText).toContain('https://open.feishu.cn/***');
        expect(res.promptText).toContain('https://api.netlify.com/***');
        expect(res.promptText).toContain('https://api.vercel.com/***');
        expect(res.promptText).toContain('https://maker.ifttt.com/***');
        expect(res.promptText).toContain('https://chat.company.example/***');
        expect(res.promptText).toContain('xoxb-*** glpat-*** whsec_*** Bearer ***');
        expect(res.promptText).toContain('Stripe: sk_live_*** sk_test_*** rk_live_***');
        expect(res.promptText).toContain('X-API-Key: ***');
        expect(res.promptText).toContain('AWS_SECRET_ACCESS_KEY=***');
        expect(res.promptText).toContain('CLOUDFLARE_API_TOKEN="***"');
        expect(res.promptText).toContain('"client_secret": "***"');
        expect(res.promptText).toContain('OPENAI_API_KEY=$MY_LOCAL_ENV_VAR');
        expect(res.promptText).toContain('const key = process.env.STRIPE_SECRET_KEY');
        expect(res.promptText).toContain('https://api.slack.com/messaging/webhooks');
        expect(res.promptText).toContain('https://docs.github.com/en/webhooks/using-webhooks');
        expect(res.promptText).toContain('https://github.com/LodyAI/Lody/pull/3913');
        expect(res.promptText).toContain('https://registry.npmjs.org/@scope/pkg-name');
      }

      const splitCases = [
        `HEAD_TAG ${stripeLivePrefix}HEAD_STRIPE_SECRET_0123456789 ${'x '.repeat(40_000)}${stripeLivePrefix}TAIL_STRIPE_SECRET_0123456789`,
        `HEAD_TAG ${stripeLivePrefix}${'x'.repeat(80_000)}TAIL_STRIPE_SECRET`,
        `HEAD_TAG\nAWS_SECRET_ACCESS_KEY=${' '.repeat(60_000)}TAIL_AWS_ENV_SECRET_123456`,
        `HEAD_TAG https://hooks.slack.com/services/T00000000/B00000000/${'x'.repeat(80_000)}TAIL_WEBHOOK_SECRET`,
      ];
      for (const hugeSecret of splitCases) {
        for (const splitResult of runBothCrossProviderModes([
          msg('u-huge-secret', 'user', hugeSecret),
        ])) {
          expect(splitResult.promptText).toContain('HEAD_TAG');
          expect(splitResult.promptText).not.toContain('HEAD_STRIPE_SECRET_0123456789');
          expect(splitResult.promptText).not.toContain('TAIL_STRIPE_SECRET');
          expect(splitResult.promptText).not.toContain('TAIL_AWS_ENV_SECRET_123456');
          expect(splitResult.promptText).not.toContain('TAIL_WEBHOOK_SECRET');
          expect(splitResult.stats.truncated).toBe(true);
        }
      }
    });

    it('redacts JSON credential headers, multi-word/multiline/unclosed/YAML secrets, and straddling split cuts while keeping code refs', () => {
      const awsExampleKeyId = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
      const secretMarkers = [
        'json-x-api-key-secret',
        'spaced secret key',
        'short_tok',
        'TRAILING_LEAK',
        'tok-sec-123',
        'header-tok-sec-456',
        'proxSecret12',
        'cookieSecret1',
        'cookieSecret2',
        'goArrSecret1',
        'goArrSecret2',
        'harHeaderSecret1',
        'escapedHeaderSecret1',
        'multi word escaped',
        'curl multi word',
        'curlSid',
        'curlTok',
        'plainSid',
        'plainSecret',
        awsExampleKeyId,
        'sigSecret999',
        'correct horse battery staple',
        'L1_SECRET',
        'L2_SECRET',
        'L3_SECRET',
        'escapedPassSecret',
        'T1_SECRET',
        'T2_SECRET',
        'YAML_L1_SECRET',
        'YAML_L2_SECRET',
        'UNCLOSED_L1',
        'UNCLOSED_L2',
      ];
      const payload = [
        'JSON headers: {"X-API-Key": "json-x-api-key-secret", "x-api-key": "spaced secret key", "Authorization": "Bearer short_tok", "Proxy-Authorization": "Basic proxSecret12", "Cookie": "sid=cookieSecret1; csrf=cookieSecret2"}',
        'Auth bypass check: {"Authorization": "Bearer abcdefghij0123456789 TRAILING_LEAK", "authToken": "Token tok-sec-123"}',
        'Auth token scheme: {"Authorization": "Token header-tok-sec-456"}',
        'Go & HAR: {"X-API-Key": ["goArrSecret1", "goArrSecret2"], "har": {"name": "X-API-Key", "value": "harHeaderSecret1"}}',
        'Escaped JSON: "{\\"X-API-Key\\":\\"escapedHeaderSecret1\\",\\"password\\":\\"multi word escaped\\"}"',
        'Curl 1: curl -H "X-API-Key: curl multi word" -H \'Cookie: curlSid=111; curlTok=222\' https://api.example.com',
        'Cookie: plainSid=333; plainSecret=444',
        `Authorization: AWS4-HMAC-SHA256 Credential=${awsExampleKeyId}/20261206/us-east-1/s3/aws4_request, Signature=sigSecret999`,
        'PASSWORD="correct horse battery staple"',
        'PRIVATE_KEY="L1_SECRET\nL2_SECRET\nL3_SECRET"',
        '{"password": "a \\"escapedPassSecret\\" b"}',
        'apiSecret: `T1_SECRET\nT2_SECRET`',
        'private_key: |\n  YAML_L1_SECRET\n  YAML_L2_SECRET\nsafe: ok',
        'Code refs: X-API-Key: $MY_API_KEY {"Authorization": "Bearer ${process.env.API_TOKEN}"} PASSWORD="$MY_PASSWORD" OPENAI_API_KEY=$MY_LOCAL_ENV_VAR const key = process.env.STRIPE_SECRET_KEY',
        'Types & metadata: interface Cfg { apiKey: string; password: string; is_secret: boolean; } {"headerName": "X-API-Key", "x-idempotency-key": "req-123", "token_url": "https://oauth.example.com/token"}',
      ].join('\n');

      for (const res of runBothCrossProviderModes([
        msg('u-json-secrets', 'user', payload),
        msg('u-unclosed', 'user', 'HEAD_UNCLOSED\nPASSWORD="UNCLOSED_L1\nUNCLOSED_L2'),
      ])) {
        for (const marker of secretMarkers) {
          expect(res.promptText).not.toContain(marker);
        }
        expect(res.promptText).toContain('safe: ok');
        expect(res.promptText).toContain('X-API-Key: $MY_API_KEY');
        expect(res.promptText).toContain('"Authorization": "Bearer ${process.env.API_TOKEN}"');
        expect(res.promptText).toContain('PASSWORD="$MY_PASSWORD"');
        expect(res.promptText).toContain('OPENAI_API_KEY=$MY_LOCAL_ENV_VAR');
        expect(res.promptText).toContain('const key = process.env.STRIPE_SECRET_KEY');
        expect(res.promptText).toContain(
          'interface Cfg { apiKey: string; password: string; is_secret: boolean; }'
        );
        expect(res.promptText).toContain('"headerName": "X-API-Key"');
        expect(res.promptText).toContain('"x-idempotency-key": "req-123"');
        expect(res.promptText).toContain('"token_url": "https://oauth.example.com/token"');
        expect(res.promptText).toContain('HEAD_UNCLOSED\nPASSWORD="***');
      }

      const splitCases = [
        `HEAD_TAG\n{"X-API-Key": "HEAD_JSON_API_SECRET\n${'x '.repeat(40_000)}\nTAIL_JSON_API_SECRET", "safe": "TAIL_SAFE"}`,
        `HEAD_TAG\nPASSWORD="HEAD_UNCLOSED_SECRET\n${'y '.repeat(40_000)}\nTAIL_UNCLOSED_SECRET`,
        `HEAD_TAG\n{"X-API-Key":${' '.repeat(60_000)}"TAIL_SPACED_API_SECRET", "safe": "TAIL_SAFE"}`,
        `HEAD_TAG\nCookie: head_sid=HEAD_COOKIE_SECRET; pad=${'z'.repeat(60_000)}; tail_sid=TAIL_COOKIE_SECRET\nTAIL_SAFE`,
        `HEAD_TAG\nprivate_key: |\n  HEAD_YAML_SECRET\n${'  LINE_SECRET\n'.repeat(5_000)}  TAIL_YAML_SECRET\nsafe: TAIL_SAFE`,
      ];
      const splitForbidden = [
        'HEAD_JSON_API_SECRET',
        'TAIL_JSON_API_SECRET',
        'HEAD_UNCLOSED_SECRET',
        'TAIL_UNCLOSED_SECRET',
        'TAIL_SPACED_API_SECRET',
        'HEAD_COOKIE_SECRET',
        'TAIL_COOKIE_SECRET',
        'HEAD_YAML_SECRET',
        'LINE_SECRET',
        'TAIL_YAML_SECRET',
      ];
      for (const hugeCase of splitCases) {
        for (const splitResult of runBothCrossProviderModes([
          msg('u-split-fields', 'user', hugeCase),
        ])) {
          expect(splitResult.promptText).toContain('HEAD_TAG');
          if (hugeCase.includes('TAIL_SAFE')) {
            expect(splitResult.promptText).toContain('TAIL_SAFE');
          }
          for (const leaked of splitForbidden) {
            expect(splitResult.promptText).not.toContain(leaked);
          }
          expect(splitResult.stats.truncated).toBe(true);
        }
      }
    });

    it('redacts order-independent HAR headers, quoted/commented YAML blocks, full bare Authorization fields, fallback expressions, and array split boundaries', () => {
      const secretMarkers = [
        'harValueFirstSecret',
        'harSiblingSecret',
        'harEscapedFirstSecret',
        'QUOTED_YAML_L1',
        'QUOTED_YAML_L2',
        'SINGLE_YAML_L1',
        'SINGLE_YAML_L2',
        'RAILS_TOK_1',
        'RAILS_NONCE_2',
        'tok_0123456789abcdefghij',
        'EXTRA_AUTH_PARAM',
        'leaked_val',
        'custom_sec_1',
        'custom_sec_2',
        'RAW_HEADER_TOKEN_123456',
        'RAW_X_API_KEY_123456',
        'shell_default_secret',
        'unquoted_default_secret',
        'sh1',
        'bearer_default_secret',
        'tpl_fallback_secret',
        'py_env_fallback_secret',
        'py_short',
        'js_or_fallback_secret',
        'js_nullish_secret',
        'jinja_fallback_secret',
      ];
      const payload = [
        'HAR reversed: {"value": "harValueFirstSecret", "name": "X-API-Key"}',
        'HAR sibling: {"value": "harSiblingSecret", "enabled": true, "key": "Authorization"}',
        'HAR escaped: "{\\"value\\":\\"harEscapedFirstSecret\\",\\"name\\":\\"X-API-Key\\"}"',
        '"private_key": |- # prod key\n  QUOTED_YAML_L1\n  QUOTED_YAML_L2\nsafe_after_quoted: ok',
        "'api_secret': >2+ # folded\n  SINGLE_YAML_L1\n  SINGLE_YAML_L2\nsafe_after_single: ok",
        'Authorization: Token token="RAILS_TOK_1", nonce="RAILS_NONCE_2"',
        'Authorization: Bearer tok_0123456789abcdefghij EXTRA_AUTH_PARAM=leaked_val',
        'Authorization: CustomScheme param1=custom_sec_1 param2=custom_sec_2',
        'Headers: Authorization: Token RAW_HEADER_TOKEN_123456 X-API-Key: RAW_X_API_KEY_123456',
        'Authorization: required for admin endpoints',
        'API_KEY="${API_KEY:-shell_default_secret}"',
        'API_KEY=${API_KEY:=unquoted_default_secret}',
        'API_KEY=${A:-sh1}',
        '{"Authorization": "Bearer ${TOKEN:-bearer_default_secret}"}',
        'apiKey: `${process.env.API_KEY || "tpl_fallback_secret"}`',
        'api_key = os.environ.get("API_KEY", "py_env_fallback_secret")',
        'api_key = os.getenv("API_KEY", "py_short")',
        'apiKey = process.env.API_KEY || "js_or_fallback_secret"',
        "apiKey = process.env.API_KEY ?? 'js_nullish_secret'",
        '{"api_key": "{{ env.API_KEY | default(\'jinja_fallback_secret\') }}"}',
        'Safe refs: OPENAI_API_KEY=${MY_LOCAL_ENV_VAR} API_KEY=os.environ["API_KEY"] AUTH_KEY=os.environ.get("API_KEY") BOT_TOKEN=os.getenv("API_KEY") apiKey=process.env.API_KEY || process.env.FALLBACK_KEY {"api_key": "{{ secrets.API_KEY }}"}',
      ].join('\n');

      for (const res of runBothCrossProviderModes([msg('u-r15-edge', 'user', payload)])) {
        for (const marker of secretMarkers) {
          expect(res.promptText).not.toContain(marker);
        }
        expect(res.promptText).toContain('safe_after_quoted: ok');
        expect(res.promptText).toContain('safe_after_single: ok');
        expect(res.promptText).toContain('Authorization: Token *** X-API-Key: ***');
        expect(res.promptText).toContain('Authorization: required for admin endpoints');
        expect(res.promptText).toContain('OPENAI_API_KEY=${MY_LOCAL_ENV_VAR}');
        expect(res.promptText).toContain('API_KEY=os.environ["API_KEY"]');
        expect(res.promptText).toContain('AUTH_KEY=os.environ.get("API_KEY")');
        expect(res.promptText).toContain('BOT_TOKEN=os.getenv("API_KEY")');
        expect(res.promptText).toContain('apiKey=process.env.API_KEY || process.env.FALLBACK_KEY');
        expect(res.promptText).toContain('{"api_key": "{{ secrets.API_KEY }}"}');
      }

      const envArrayBody = Array.from({ length: 3_500 }, (_, idx) => `"$SAFE_ENV_${idx}"`).join(
        ', '
      );
      const splitCases = [
        `HEAD_TAG\n{"value": "HEAD_HAR_FIRST_SECRET\n${'x '.repeat(40_000)}\nTAIL_HAR_FIRST_SECRET", "enabled": true, "name": "X-API-Key"}\nTAIL_SAFE`,
        `HEAD_TAG\n"private_key": |- # huge prod key\n  HEAD_QUOTED_YAML_SECRET\n${'  LINE_YAML_SECRET\n'.repeat(5_000)}  TAIL_QUOTED_YAML_SECRET\nsafe: TAIL_SAFE`,
        `HEAD_TAG\n{"X-API-Key": [${envArrayBody}, "ARRAY_TAIL_LEAK_SECRET"], "after": "TAIL_SAFE"}`,
        `HEAD_TAG\n{"X-API-Key": [${envArrayBody}, "ARRAY_UNCLOSED_LEAK_SECRET`,
      ];
      const splitForbidden = [
        'HEAD_HAR_FIRST_SECRET',
        'TAIL_HAR_FIRST_SECRET',
        'HEAD_QUOTED_YAML_SECRET',
        'LINE_YAML_SECRET',
        'TAIL_QUOTED_YAML_SECRET',
        'ARRAY_TAIL_LEAK_SECRET',
        'ARRAY_UNCLOSED_LEAK_SECRET',
      ];
      for (const hugeCase of splitCases) {
        for (const splitResult of runBothCrossProviderModes([
          msg('u-r15-split', 'user', hugeCase),
        ])) {
          expect(splitResult.promptText).toContain('HEAD_TAG');
          if (hugeCase.includes('TAIL_SAFE')) {
            expect(splitResult.promptText).toContain('TAIL_SAFE');
          }
          for (const leaked of splitForbidden) {
            expect(splitResult.promptText).not.toContain(leaked);
          }
          expect(splitResult.stats.truncated).toBe(true);
        }
      }
    });

    it('keeps linear performance on single-line/PEM inputs and produces identical output for lazy pre-switch resume across >256 messages', () => {
      const longSingleLine = Array.from(
        { length: 5_000 },
        (_, k) => `password=val_${k}_0123456789`
      ).join(' ');
      const repeatedUnclosedPems = '-----BEGIN PRIVATE KEY----- '.repeat(5_000);
      for (const res of runBothCrossProviderModes([
        msg('u-perf-line', 'user', `START_LINE\n${longSingleLine}`),
        msg('u-perf-pems', 'user', `START_PEM\n${repeatedUnclosedPems}`),
      ])) {
        expect(res.promptText).toContain('START_LINE');
        expect(res.promptText).toContain('START_PEM');
        expect(res.promptText).toContain('[REDACTED PRIVATE KEY]');
        expect(res.promptText).not.toContain('val_4999_0123456789');
        expect(res.promptText).not.toContain('BEGIN PRIVATE KEY');
        expect(res.stats.truncated).toBe(true);
      }

      const preSwitchHistory: SessionHistoryInput[] = [
        {
          id: 'u-early',
          role: 'user',
          timestamp: '2026-10-01T00:00:00Z',
          fileDiff: [],
          items: [
            { type: 'text', text: 'EARLY_ANCHOR {"X-API-Key": "earlySecret0123"}' },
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
      const postSwitch = [
        msg('u-after-1', 'assistant', 'Post-switch {"Authorization": "Bearer post_tok_123"}'),
        msg('u-next', 'user', 'Next turn'),
      ];
      const fullHistory: SessionHistoryInput[] = [
        ...preSwitchHistory,
        switchBoundary,
        ...postSwitch,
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
      expect(resumeRes.promptText).not.toContain('earlySecret0123');
      expect(resumeRes.promptText).not.toContain('post_tok_123');
      expect(resumeRes.promptText).not.toContain('EVICTED_HEAD');
    });

    it('redacts HAR sibling brackets/braces, paren/tight fallback expressions, and YAML node properties while bounding streaming resume memory', () => {
      const secretMarkers = [
        'harBracketCommentSecret',
        'harBraceCommentSecret',
        'nestedSingleQuotedHarSecret',
        'tight_or_secret',
        'tight_nullish_secret',
        'paren_or_secret',
        'nested_paren_secret',
        'multiline_paren_secret',
        'py_paren_or_secret',
        'single_paren_literal_secret',
        'ternary_fallback_secret',
        'ANCHOR_YAML_L1',
        'ANCHOR_YAML_L2',
        'TAG_YAML_L1',
        'TAG_YAML_L2',
        'anchored_quoted_secret',
        'tagged_array_secret',
        'raw_bang_secret_123456',
      ];
      const payload = [
        'HAR bracket: {"value": "harBracketCommentSecret", "comment": "[HTTP recorder]", "name": "X-API-Key"}',
        'HAR brace: {"value": "harBraceCommentSecret", "comment": "env={prod} [recorder]", "tags": ["auth"], "name": "Authorization"}',
        'Nested HAR: {"wrapper": \'{"value": "nestedSingleQuotedHarSecret", "name": "X-API-Key"}\'}',
        'Tight OR: apiKey = process.env.API_KEY||"tight_or_secret"',
        "Tight nullish: apiKey = process.env.API_KEY??'tight_nullish_secret'",
        'Paren OR: apiKey = (process.env.API_KEY || "paren_or_secret")',
        'Nested paren: apiKey = ((process.env.API_KEY)??("nested_paren_secret"))',
        'Multiline paren: apiKey = (\n  process.env.API_KEY ||\n  "multiline_paren_secret"\n)',
        'Py paren: apiKey = (os.environ.get("API_KEY") or "py_paren_or_secret")',
        'Paren literal: apiKey = ("single_paren_literal_secret")',
        'Ternary: apiKey = process.env.API_KEY ? process.env.API_KEY : "ternary_fallback_secret"',
        'Safe tight: apiKey = process.env.API_KEY||process.env.FALLBACK_KEY',
        'Safe paren: apiKey = (process.env.API_KEY || process.env.FALLBACK_KEY)',
        'Safe note: apiKey: (see docs)',
        'Safe iface: interface Cfg2 { apiKey: string | undefined; password: string | null; }',
        'api_key: &prod |- # production\n  ANCHOR_YAML_L1\n  ANCHOR_YAML_L2\nsafe_after_anchor: ok',
        '"private_key": !!str &prod >2- # tagged anchored\n  TAG_YAML_L1\n  TAG_YAML_L2\nsafe_after_tag: ok',
        'api_key: &prod "anchored_quoted_secret"',
        'api_key: !!str ["$SAFE", "tagged_array_secret"]',
        'password: !raw_bang_secret_123456',
      ].join('\n');

      for (const res of runBothCrossProviderModes([msg('u-r16-edge', 'user', payload)])) {
        for (const marker of secretMarkers) {
          expect(res.promptText).not.toContain(marker);
        }
        expect(res.promptText).toContain('apiKey = process.env.API_KEY||process.env.FALLBACK_KEY');
        expect(res.promptText).toContain(
          'apiKey = (process.env.API_KEY || process.env.FALLBACK_KEY)'
        );
        expect(res.promptText).toContain('apiKey: (see docs)');
        expect(res.promptText).toContain(
          'interface Cfg2 { apiKey: string | undefined; password: string | null; }'
        );
        expect(res.promptText).toContain('safe_after_anchor: ok');
        expect(res.promptText).toContain('safe_after_tag: ok');
        expect(res.promptText).toContain('$SAFE');
        expect(res.promptText).toContain(
          'apiKey = process.env.API_KEY ? process.env.API_KEY : "***"'
        );
      }

      const splitCases = [
        `HEAD_TAG\n{"value": "HEAD_HAR_BRACKET_SEC\n${'x '.repeat(40_000)}\nTAIL_HAR_BRACKET_SEC", "comment": "[HTTP recorder]", "name": "X-API-Key"}\nTAIL_SAFE`,
        `HEAD_TAG\napiKey = (process.env.API_KEY || "HEAD_PAREN_SPLIT_SEC\n${'y '.repeat(40_000)}\nTAIL_PAREN_SPLIT_SEC")\nTAIL_SAFE`,
        `HEAD_TAG\napiKey = process.env.API_KEY||"HEAD_TIGHT_SPLIT_SEC\n${'z '.repeat(40_000)}\nTAIL_TIGHT_SPLIT_SEC"\nTAIL_SAFE`,
        `HEAD_TAG\napi_key: &prod |- # production\n  HEAD_ANCHOR_SPLIT_SEC\n${'  LINE_ANCHOR_SEC\n'.repeat(5_000)}  TAIL_ANCHOR_SPLIT_SEC\nsafe: TAIL_SAFE`,
      ];
      const splitForbidden = [
        'HEAD_HAR_BRACKET_SEC',
        'TAIL_HAR_BRACKET_SEC',
        'HEAD_PAREN_SPLIT_SEC',
        'TAIL_PAREN_SPLIT_SEC',
        'HEAD_TIGHT_SPLIT_SEC',
        'TAIL_TIGHT_SPLIT_SEC',
        'HEAD_ANCHOR_SPLIT_SEC',
        'LINE_ANCHOR_SEC',
        'TAIL_ANCHOR_SPLIT_SEC',
      ];
      for (const hugeCase of splitCases) {
        for (const splitResult of runBothCrossProviderModes([
          msg('u-r16-split', 'user', hugeCase),
        ])) {
          expect(splitResult.promptText).toContain('HEAD_TAG');
          expect(splitResult.promptText).toContain('TAIL_SAFE');
          for (const leaked of splitForbidden) {
            expect(splitResult.promptText).not.toContain(leaked);
          }
          expect(splitResult.stats.truncated).toBe(true);
        }
      }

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
    });

    it('redacts quoted-first fallbacks, space-free/multiline ternaries, nested HAR after failing siblings, multiline YAML properties, and counts anchor in budget', () => {
      const secretMarkers = [
        'quoted_or_fallback_sec',
        'empty_nullish_fallback_sec',
        'quoted_ternary_true_sec',
        'quoted_ternary_false_sec',
        'header_quoted_fallback_sec',
        'tight_ternary_true_sec',
        'tight_ternary_false_sec',
        'half_tight_ternary_true_sec',
        'half_tight_ternary_false_sec',
        'call_ternary_true_sec',
        'call_ternary_false_sec',
        'ml_ternary_true_sec',
        'ml_ternary_false_sec',
        'ml_trailing_or_sec',
        'earlyNestedHarSecret',
        'valueFieldNestedHarSecret',
        'unclosedValueNestedHarSec',
        'ML_YAML_SEC_1',
        'ML_YAML_SEC_2',
        'ML_YAML_SEC_3',
        'ML_YAML_QUOTED_SEC',
        'ML_YAML_PLAIN_SEC_12345',
        'NESTED_MAP_SECRET',
        'URL_QUERY_SECRET_12345',
      ];
      const payload = [
        'Quoted OR: apiKey = "$ENV_KEY" || "quoted_or_fallback_sec"',
        'Empty nullish: apiKey = "" ?? "empty_nullish_fallback_sec"',
        'Quoted ternary: apiKey = "a" ? "quoted_ternary_true_sec" : "quoted_ternary_false_sec"',
        'Authorization: "$ENV_AUTH" || "Bearer header_quoted_fallback_sec"',
        'Tight ternary: apiKey = flag?"tight_ternary_true_sec":"tight_ternary_false_sec"',
        'Mixed ternary: apiKey = flag ? "half_tight_ternary_true_sec":"half_tight_ternary_false_sec"',
        'Call ternary: apiKey = isProd()?"call_ternary_true_sec":"call_ternary_false_sec"',
        'Env ternary: apiKey = flag?process.env.PRIMARY_KEY:"tight_ternary_false_sec"',
        'ML ternary:\napiKey = flag\n  ? "ml_ternary_true_sec"\n  : "ml_ternary_false_sec"',
        'ML trailing OR:\napiKey = process.env.PRIMARY_KEY ||\n  "ml_trailing_or_sec"',
        'Prose Q: Did you set api_key="$SAFE_REF"? Authentication still enabled.',
        'URL ref: auth_url = https://example.com/oauth?scope=read&mode=code api_key = https://example.com/oauth?token=URL_QUERY_SECRET_12345',
        'HAR sibling array: {"tags": [\'{"value":"earlyNestedHarSecret","name":"X-API-Key"}\', {"nested": 1}], "name": "Other"}',
        'HAR in value: {"value": \'{"name":"X-API-Key","value":"valueFieldNestedHarSecret"}\', "name": "Content-Type"}',
        "HAR unclosed value: {\"value\": \"{'name':'X-API-Key','value':'unclosedValueNestedHarSec'}",
        'api_key: &prod\n  |- # production multiline\n  ML_YAML_SEC_1\n  ML_YAML_SEC_2\nsafe_after_ml_yaml: ok',
        'api_key: # comment\n  &prod\n  !secret\n  |-\n  ML_YAML_SEC_3\nsafe_after_comment_yaml: ok',
        'api_key: &prod\n  "ML_YAML_QUOTED_SEC"',
        'api_key: &prod\n  ML_YAML_PLAIN_SEC_12345',
        'api_key: &prod\n  sub_secret: NESTED_MAP_SECRET',
      ].join('\n');

      for (const res of runBothCrossProviderModes([msg('u-r17-edge', 'user', payload)])) {
        for (const marker of secretMarkers) {
          expect(res.promptText).not.toContain(marker);
        }
        expect(res.promptText).toContain('Authentication still enabled.');
        expect(res.promptText).toContain('flag?process.env.PRIMARY_KEY:"***"');
        expect(res.promptText).toContain('safe_after_ml_yaml: ok');
        expect(res.promptText).toContain('safe_after_comment_yaml: ok');
        expect(res.promptText).toContain('auth_url = https://example.com/oauth');
        expect(res.promptText).toContain('api_key = ***');
      }

      const splitCases = [
        `HEAD_TAG\napiKey = "$ENV_KEY" || "HEAD_QUOTED_OR_SPLIT_SEC\n${'x '.repeat(40_000)}\nTAIL_QUOTED_OR_SPLIT_SEC"\nTAIL_SAFE`,
        `HEAD_TAG\napiKey = flag?"HEAD_TIGHT_TERNARY_SEC\n${'y '.repeat(40_000)}\nTAIL_TIGHT_TERNARY_SEC":process.env.FALLBACK\nTAIL_SAFE`,
        `HEAD_TAG\n{"tags": ['{"value":"HEAD_HAR_NEST_SPLIT_SEC\n${'z '.repeat(40_000)}\nTAIL_HAR_NEST_SPLIT_SEC","name":"X-API-Key"}', {"nested": 1}]}\nTAIL_SAFE`,
        `HEAD_TAG\napi_key: &prod\n  |-\n  HEAD_ML_YAML_SPLIT_SEC\n${'  LINE_ML_YAML_SEC\n'.repeat(5_000)}  TAIL_ML_YAML_SPLIT_SEC\nsafe: TAIL_SAFE`,
      ];
      const splitForbidden = [
        'HEAD_QUOTED_OR_SPLIT_SEC',
        'TAIL_QUOTED_OR_SPLIT_SEC',
        'HEAD_TIGHT_TERNARY_SEC',
        'TAIL_TIGHT_TERNARY_SEC',
        'HEAD_HAR_NEST_SPLIT_SEC',
        'TAIL_HAR_NEST_SPLIT_SEC',
        'HEAD_ML_YAML_SPLIT_SEC',
        'LINE_ML_YAML_SEC',
        'TAIL_ML_YAML_SPLIT_SEC',
      ];
      for (const hugeCase of splitCases) {
        for (const splitResult of runBothCrossProviderModes([
          msg('u-r17-split', 'user', hugeCase),
        ])) {
          expect(splitResult.promptText).toContain('HEAD_TAG');
          expect(splitResult.promptText).toContain('TAIL_SAFE');
          for (const leaked of splitForbidden) {
            expect(splitResult.promptText).not.toContain(leaked);
          }
          expect(splitResult.stats.truncated).toBe(true);
        }
      }

      const builderWithHeavyAnchor = createReplayPromptBuilder({
        mode: 'agent_switch',
        maxChars: 1_500,
      });
      builderWithHeavyAnchor.add(
        msg('u-anchor', 'user', `ANCHOR_HEAD api_key = "${'a'.repeat(11_000)}"`)
      );
      for (let idx = 1; idx <= 4; idx += 1) {
        builderWithHeavyAnchor.add(
          msg(`a-fill-${idx}`, 'assistant', `MSG_${idx} api_key = "${'b'.repeat(5_000)}"`)
        );
      }
      const budgeted = builderWithHeavyAnchor.finish();
      expect(budgeted.promptText).toContain('ANCHOR_HEAD');
      expect(budgeted.promptText).toContain('MSG_3');
      expect(budgeted.promptText).toContain('MSG_4');
      expect(budgeted.promptText).not.toContain('MSG_1');
      expect(budgeted.promptText).not.toContain('MSG_2');
      expect(budgeted.stats.messagesOmitted).toBeGreaterThanOrEqual(2);
    });
  });
});
