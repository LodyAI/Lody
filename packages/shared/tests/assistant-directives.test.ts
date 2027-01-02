import { describe, expect, it } from 'vitest';
import {
  AssistantDirectiveStream,
  MAX_ASSISTANT_DIRECTIVE_LENGTH,
  stripAssistantDirectives,
} from '../src/assistant-directives';
import { applyNotificationOnHistory } from '../src/acp/history-apply';
import { parseSessionNotifications } from '../src/acp/schema';
import {
  buildConversationMarkdown,
  collectConversationMessages,
} from '../src/conversation-markdown';
import { buildReplayPromptFromHistory } from '../src/replay-prompt-builder';
import type { SessionHistoryInput } from '../src/schema';

describe('stripAssistantDirectives', () => {
  it.each([
    ['::browser-complete{title="Saved Claude desktop screenshot"}', ''],
    [
      '::browser-complete{title="Saved Claude desktop screenshot"}Claude 的实机截图已保存。',
      'Claude 的实机截图已保存。',
    ],
    [
      '::browser-complete{title="Checked Claude folder alignment"}\n\n本机 Claude 正好也有 `rndmaster-dev`。',
      '本机 Claude 正好也有 `rndmaster-dev`。',
    ],
    ['::browser-complete{title="确认桌面连接仍超时"} 正在重试连接。', '正在重试连接。'],
    ['::browser-complete{title="Step 1"}\r\n::browser-complete{title="Step 2"}\r\nDone.', 'Done.'],
    ['::browser-complete{title="Step 1"} ::browser-complete{title="Step 2"} Done.', 'Done.'],
    ['First.\n::browser-complete{title="Done"}\nSecond.', 'First.\nSecond.'],
    ['First.\n\n::browser-complete{title="Done"}\n\nSecond.', 'First.\n\nSecond.'],
    ['First.\n::browser-complete{title="Done"}\n\nSecond.', 'First.\n\nSecond.'],
    ['Before ::browser-complete{title="Done"} after', 'Before after'],
    ['::browser-complete{title="Done"}\n  - indented list item', '  - indented list item'],
    [
      [
        ':browser-complete{title="one colon"}',
        "::browser-complete{ title = 'single quoted' }",
        ':::browser-complete{title=unquoted status=ok}',
        '::browser-complete{title="Say \\"hi\\" and keep {braces}"}',
        '::browser-complete{title="Checked `rndmaster-dev` & https://example.com"}',
        '::browser-complete{title="C:\\repo\\"}',
        '::browser-complete{}',
        'Final answer.',
      ].join('\n'),
      'Final answer.',
    ],
  ])('strips valid browser-complete directives (%#)', (input, expected) => {
    expect(stripAssistantDirectives(input)).toBe(expected);
  });

  it('preserves code spans, fences, escapes, malformed forms, and other directives', () => {
    const directive = '::browser-complete{title="Saved Claude desktop screenshot"}';
    for (const text of [
      `Use \`${directive}\` in examples.`,
      `Use \`\`${directive}\`\` in examples.`,
      `\`\`\`markdown\n${directive}\n\`\`\``,
      `~~~\n${directive}\n~~~`,
      `\\${directive}`,
      '::::browser-complete{title="four colons"}',
      '::browser-complete{title="a" title="b"}',
      '::browser-complete{title="line\nbreak"}',
      '::browser-complete{title="unclosed"',
      '::browser-complete{broken}',
      ':codex-file-citation{path="src/app.ts" purpose="source"}',
      ':codex-followup[Run tests]{prompt="Run tests"}',
      '::code-comment{title="Fix bug" body="Details" file="a.ts"}',
    ]) {
      expect(stripAssistantDirectives(text)).toBe(text);
    }

    expect(stripAssistantDirectives(`\\\\${directive}Done.`)).toBe('\\\\Done.');
    expect(
      stripAssistantDirectives(`\`\`\`text\n${directive}\n\`\`\`\n${directive}\nVisible.`)
    ).toBe(`\`\`\`text\n${directive}\n\`\`\`\nVisible.`);
    expect(stripAssistantDirectives(`\`\`\`${directive}\`\`\` ${directive}Visible.`)).toBe(
      `\`\`\`${directive}\`\`\` Visible.`
    );
    expect(stripAssistantDirectives(`Don\`t panic.\n\n${directive}\nVisible.`)).toBe(
      'Don`t panic.\n\nVisible.'
    );
  });

  it('handles malformed inputs in linear time', () => {
    for (const text of [
      `::browser-complete{title=${'!a='.repeat(5000)}"}`,
      `::browser-complete{title=a${' '.repeat(5000)}!}`,
      '::browser-complete{title="x '.repeat(5000),
    ]) {
      const started = performance.now();
      expect(stripAssistantDirectives(text)).toBe(text);
      expect(performance.now() - started).toBeLessThan(1000);
    }
  });
});

describe('AssistantDirectiveStream', () => {
  it.each([
    '::browser-complete{title="Saved Claude desktop screenshot"}Claude 的实机截图已保存。',
    '::browser-complete{title="Checked Claude folder alignment"}',
    '::browser-complete{title="Saved"}\r\n\r\nNext line.',
    '::browser-complete{title="Checked \\"`rndmaster-dev`\\""}Visible.',
    '```markdown\n::browser-complete{title="example"}\n```\n::browser-complete{title="real"}\nVisible.',
    '```::browser-complete{title="example"}``` ::browser-complete{title="real"}Visible.',
    'See :codex-file-citation{path="a.ts"} ::browser-complete{title="Done"} next.',
    '::browser-complete{title="Done"}\r',
    'Wait :browser-complete{title="unclosed',
  ])('matches whole-text output at every split (%#)', (text) => {
    const expected = stripAssistantDirectives(text);
    for (let split = 0; split <= text.length; split += 1) {
      const stream = new AssistantDirectiveStream();
      const output =
        stream.push(text.slice(0, split)) + stream.push(text.slice(split)) + stream.flush();
      expect(output).toBe(expected);
    }
  });

  it('streams normal prose immediately and bounds oversized unfinished directives', () => {
    const stream = new AssistantDirectiveStream();
    expect(stream.push('Hello world')).toBe('Hello world');
    expect(stream.push('::browser-')).toBe('');
    expect(stream.push('complete{title="Done"}')).toBe('');
    expect(stream.push(' next')).toBe(' next');
    expect(stream.flush()).toBe('');

    const oversized = `::browser-complete{title="${'a'.repeat(MAX_ASSISTANT_DIRECTIVE_LENGTH + 100)}`;
    const bounded = new AssistantDirectiveStream();
    expect(bounded.push(oversized)).toBe(oversized);
    expect(bounded.flush()).toBe('');
  });
});

describe('assistant directive boundaries across history, export, and replay', () => {
  it('strips split and standalone browser-complete chunks in history-apply', () => {
    const commentary = (text: string) => ({
      sessionId: 'acp-1',
      update: {
        sessionUpdate: 'agent_message_chunk' as const,
        content: { type: 'text' as const, text },
        _meta: { lody: { messagePhase: 'commentary' as const } },
      },
    });
    const history: SessionHistoryInput[] = [
      {
        id: 'u1',
        role: 'user',
        items: [{ type: 'text', text: 'screenshot' }],
        createdAt: '2026-12-30T00:00:00Z',
      },
    ];
    const next = applyNotificationOnHistory(
      history,
      parseSessionNotifications([
        commentary('::browser-complete{title="Saved '),
        commentary('Claude desktop screenshot"}'),
        commentary('Claude 的实机截图已保存。'),
      ])
    );
    expect(next[1]?.items).toEqual([
      { type: 'text', text: 'Claude 的实机截图已保存。', messagePhase: 'commentary' },
    ]);

    const standalone = applyNotificationOnHistory(
      [],
      parseSessionNotifications([commentary('::browser-complete{title="Checked alignment"}')])
    );
    expect(standalone).toEqual([]);
  });

  it('strips persisted assistant directives in export and replay while preserving user turns', () => {
    const raw = '::browser-complete{title="Saved Claude desktop screenshot"}';
    const history: SessionHistoryInput[] = [
      {
        id: 'u1',
        role: 'user',
        items: [{ type: 'text', text: `Fix ${raw} leak` }],
        createdAt: '2026-12-30T00:00:00Z',
      },
      {
        id: 'a1',
        role: 'assistant',
        finished: true,
        items: [
          { type: 'text', text: raw, messagePhase: 'commentary' },
          { type: 'text', text: `${raw}Claude 的实机截图已保存。`, messagePhase: 'commentary' },
          { type: 'text', text: `Final answer with \`${raw}\` kept.` },
        ],
        createdAt: '2026-12-30T00:00:01Z',
      },
    ];

    const collected = collectConversationMessages(history);
    expect(collected[0]?.text).toBe(`Fix ${raw} leak`);
    expect(collected[1]?.text).toBe(
      `Claude 的实机截图已保存。\n\nFinal answer with \`${raw}\` kept.`
    );

    const exported = buildConversationMarkdown({ history }).markdown;
    expect(exported).toContain(`Fix ${raw} leak`);
    expect(exported).toContain('Claude 的实机截图已保存。');
    expect(exported).toContain(`\`${raw}\``);
    expect(exported).not.toContain(`${raw}Claude`);

    const replay = buildReplayPromptFromHistory({ history, mode: 'resume' }).promptText;
    expect(replay).toContain(`Fix ${raw} leak`);
    expect(replay).toContain('Claude 的实机截图已保存。');
    expect(replay).not.toContain(`${raw}Claude`);
  });
});
