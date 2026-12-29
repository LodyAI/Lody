import { describe, expect, it } from 'vitest';
import {
  buildConversationMarkdown,
  collectConversationMessages,
  estimateTokenCount,
  CONVERSATION_MARKDOWN_MAX_CHARS,
  CONVERSATION_MARKDOWN_MAX_TOKENS,
} from '../src/conversation-markdown';
import { formatMessageQuote } from '../src/message-quote';
import type { MessageContent } from '../src/ai';
import type { SessionHistoryInput } from '../src/schema';

let nextId = 0;

it('skips partial text/thought records without breaking conversation copy', () => {
  const history = [
    entry('assistant', [
      { type: 'text' },
      { type: 'thought' },
      textItem('Kept'),
    ] as MessageContent[]),
  ];
  expect(buildConversationMarkdown({ history, workspaceId: 'ws' }).markdown).toContain('Kept');
});

it('exports workspace-scoped links while leaving source history untouched', () => {
  const history = [entry('user', [textItem('See [Old](session://child) and `session://example`')])];
  const snapshot = structuredClone(history);
  const result = buildConversationMarkdown({ history, workspaceId: 'ws_1' });
  expect(result.markdown).toContain('[Old](lody://session/child?workspace=ws_1)');
  expect(result.markdown).toContain('`session://example`');
  expect(result.stats.chars).toBe(result.markdown.length);
  expect(history).toEqual(snapshot);
});

function entry(
  role: 'user' | 'assistant' | 'system',
  items: MessageContent[]
): SessionHistoryInput {
  nextId += 1;
  return {
    id: `entry-${nextId}`,
    role,
    timestamp: nextId,
    fileDiff: [],
    items: items as SessionHistoryInput['items'],
  } as SessionHistoryInput;
}

function textItem(text: string): MessageContent {
  return { type: 'text', text };
}

function toolCall(
  title: string,
  output: string,
  terminal = false,
  toolName?: string
): MessageContent {
  return {
    type: 'tool_call',
    toolCallId: `tool-${(nextId += 1)}`,
    title,
    toolName,
    status: 'completed',
    kind: 'other',
    content: terminal
      ? [
          { type: 'terminal_command', command: 'npm', args: ['install'] },
          { type: 'terminal_output', output },
        ]
      : [{ type: 'content', content: { type: 'text', text: output } }],
  } as MessageContent;
}

/** A conversation whose bulk is tool output, not prose. */
function heavyHistory(turns: number, outputChars: number): SessionHistoryInput[] {
  const history: SessionHistoryInput[] = [];
  for (let i = 0; i < turns; i += 1) {
    history.push(entry('user', [textItem(`Question ${i}`)]));
    history.push(
      entry('assistant', [
        { type: 'thought', text: `deliberating ${i} `.repeat(200) },
        toolCall(`Read src/file-${i}.ts`, `line ${i} `.repeat(outputChars / 8), false, 'Read'),
        toolCall(`Bash ${i}`, `stdout ${i} `.repeat(outputChars / 8), true, 'Bash'),
        textItem(`Answer ${i}`),
      ])
    );
  }
  return history;
}

describe('share message token estimates', () => {
  it('preserves the recorded model instead of substituting another turn configuration', () => {
    const recorded = entry('assistant', [textItem('Answer')]);
    recorded.modelInfo = { modelId: 'recorded-model', name: 'Recorded Model' };
    recorded.inputConfig = { modelId: 'requested-model' };
    const legacy = entry('assistant', [textItem('Legacy answer')]);
    legacy.inputConfig = { modelId: 'legacy-model' };
    const unknown = entry('assistant', [textItem('Unknown model')]);
    expect(
      collectConversationMessages([recorded, legacy, unknown]).map((message) => message.modelName)
    ).toEqual(['Recorded Model', 'legacy-model', undefined]);
  });

  it('keeps the card prose-only while counting folded thinking, plans and tool output', () => {
    const history = [
      entry('assistant', [
        { type: 'thought', text: 't'.repeat(400) },
        {
          type: 'plan',
          entries: [{ content: 'p'.repeat(40), status: 'completed', priority: 'medium' }],
        },
        {
          type: 'proposed_plan',
          turnId: 'turn',
          markdown: 'm'.repeat(40),
          status: 'completed',
          isLatest: true,
        },
        toolCall('Read', 'o'.repeat(4000)),
        textItem('Done'),
      ]),
    ];
    const [message] = collectConversationMessages(history);
    expect(message?.text).toBe('Done');
    expect(message?.estimatedTokens).toBe(1122);
    expect(JSON.stringify(message)).not.toContain('o'.repeat(40));
  });

  it('counts terminal and diff content without counting a duplicate raw output', () => {
    const item: MessageContent = {
      type: 'tool_call',
      toolCallId: 'tool-count',
      title: 'Edit',
      status: 'completed',
      rawInput: { command: 'test' },
      rawOutput: { duplicate: 'x'.repeat(10000) },
      content: [
        { type: 'terminal_command', command: 'test' },
        { type: 'terminal_output', output: 'o'.repeat(400) },
        { type: 'diff', path: 'file', oldText: 'a'.repeat(40), newText: 'b'.repeat(80) },
      ],
    };
    const [message] = collectConversationMessages([entry('assistant', [item, textItem('Done')])]);
    expect(message?.estimatedTokens).toBe(
      133 + estimateTokenCount(JSON.stringify({ command: 'test' }))
    );
  });

  it('keeps estimates on their own messages and counts raw output without display blocks', () => {
    const first = entry('assistant', [{ type: 'thought', text: '中文测试' }, textItem('Done')]);
    const second = entry('assistant', [
      {
        type: 'tool_call',
        toolCallId: 'raw',
        title: 'Tool',
        status: 'completed',
        rawOutput: { result: 'x'.repeat(400) },
      },
      textItem('Next'),
    ]);
    const result = collectConversationMessages([first, second]);
    expect(result[0]?.estimatedTokens).toBe(5);
    expect(result[1]?.estimatedTokens).toBe(
      2 + estimateTokenCount(JSON.stringify({ result: 'x'.repeat(400) }))
    );
  });

  it('collects image references in order without carrying bytes', () => {
    const history = [
      entry('user', [
        textItem('看一下这个报错'),
        {
          type: 'image',
          imageId: 'img-a',
          mimeType: 'image/png',
          sizeBytes: 1234,
          width: 800,
          height: 600,
          fileName: 'error.png',
        } as MessageContent,
        {
          type: 'image_group',
          images: [
            {
              imageId: 'img-b',
              mimeType: 'image/jpeg',
              sizeBytes: 4321,
              transport: 'local',
              machineId: 'machine-1',
              localImageId: 'local-b',
            },
            {
              imageId: 'img-c',
              mimeType: 'image/png',
              sizeBytes: 9,
              encryption: {
                v: 1,
                key: 'k',
                resourceId: 'r',
                kind: 'image',
                sizeBytes: 9,
                fileName: 'c.png',
                mimeType: 'image/png',
                parts: ['img-c'],
              },
            },
          ],
        } as MessageContent,
      ]),
    ];
    const [message] = collectConversationMessages(history);
    expect(message?.text).toBe('看一下这个报错');
    expect(message?.images?.map((image) => image.imageId)).toEqual(['img-a', 'img-b', 'img-c']);
    expect(message?.images?.[0]).toEqual({
      imageId: 'img-a',
      mimeType: 'image/png',
      sizeBytes: 1234,
      width: 800,
      height: 600,
      fileName: 'error.png',
    });
    expect(message?.images?.[1]?.transport).toBe('local');
    expect(message?.images?.[2]?.encryption?.resourceId).toBe('r');
  });

  it('keeps an image-only turn and omits the field for prose-only turns', () => {
    const history = [
      entry('user', [
        {
          type: 'image',
          imageId: 'img-only',
          mimeType: 'image/png',
          sizeBytes: 5,
        } as MessageContent,
      ]),
      entry('assistant', [textItem('Pure prose')]),
      entry('assistant', [
        {
          type: 'tool_call',
          toolCallId: 't',
          title: 'Read',
          status: 'completed',
        } as MessageContent,
      ]),
    ];
    const result = collectConversationMessages(history);
    expect(result).toHaveLength(2);
    expect(result[0]?.text).toBe('');
    expect(result[0]?.images?.map((image) => image.imageId)).toEqual(['img-only']);
    expect(result[1]?.images).toBeUndefined();
  });

  it('preserves and rebases valid message_quote and mention spans across joined text items', () => {
    const quote = formatMessageQuote('**Bold** line\n\n- item');
    const firstText = `${quote}\n\nWhy does @src/app.ts fail?`;
    const fileStart = firstText.indexOf('@src/app.ts');
    const secondText = 'Also check $review-diff';
    const skillStart = secondText.indexOf('$review-diff');
    const userTurn = entry('user', [
      {
        type: 'text',
        text: firstText,
        spans: [
          {
            start: 0,
            end: quote.length,
            kind: 'message_quote',
            label: '[Bold line item]',
            target: 'q-1',
            quoteVersion: 1,
          },
          {
            start: fileStart,
            end: fileStart + '@src/app.ts'.length,
            kind: 'file',
            label: '@src/app.ts',
            target: 'src/app.ts',
          },
        ],
      },
      {
        type: 'text',
        text: secondText,
        spans: [
          {
            start: skillStart,
            end: skillStart + '$review-diff'.length,
            kind: 'skill',
            label: '$review-diff',
          },
          {
            start: 0,
            end: 4,
            kind: 'message_quote',
            label: '[Bad]',
            quoteVersion: 1,
          },
        ],
      },
    ]);

    const [message] = collectConversationMessages([userTurn]);
    expect(message?.text).toBe(`${firstText}\n\n${secondText}`);
    expect(message?.spans).toEqual([
      {
        start: 0,
        end: quote.length,
        kind: 'message_quote',
        label: '[Bold line item]',
        target: 'q-1',
        quoteVersion: 1,
      },
      {
        start: fileStart,
        end: fileStart + '@src/app.ts'.length,
        kind: 'file',
        label: '@src/app.ts',
        target: 'src/app.ts',
      },
      {
        start: firstText.length + 2 + skillStart,
        end: firstText.length + 2 + skillStart + '$review-diff'.length,
        kind: 'skill',
        label: '$review-diff',
      },
    ]);

    const [plain] = collectConversationMessages([entry('user', [textItem('No spans here')])]);
    expect(plain?.spans).toBeUndefined();
  });
});

describe('buildConversationMarkdown', () => {
  it('trims tool output down to the character and token budget', () => {
    const result = buildConversationMarkdown({ history: heavyHistory(12, 8_000) });

    expect(result.markdown.length).toBeLessThanOrEqual(CONVERSATION_MARKDOWN_MAX_CHARS);
    expect(result.stats.estimatedTokens).toBeLessThanOrEqual(CONVERSATION_MARKDOWN_MAX_TOKENS);
    expect(result.stats.overBudget).toBe(false);
    expect(result.markdown).toContain('Trimmed to fit');
  });

  it('never drops message text, even when tool output has to go', () => {
    const history = heavyHistory(12, 8_000);
    const result = buildConversationMarkdown({ history });

    for (let i = 0; i < 12; i += 1) {
      expect(result.markdown).toContain(`Question ${i}`);
      expect(result.markdown).toContain(`Answer ${i}`);
    }
  });

  it('keeps the history a conversation was forked from when it is forked again', () => {
    const forkFile = {
      type: 'file',
      fileId: 'fork-file',
      fileName: 'Earlier.md',
      mimeType: 'text/vnd.lody.forked-conversation+markdown',
      sizeBytes: 20,
      sha256: 'a'.repeat(64),
      textPreview: true,
      transport: 'r2',
      uploadedAt: 1,
    } as MessageContent;
    const history = [entry('user', [forkFile, textItem('Continue from here')])];

    const { markdown } = buildConversationMarkdown({
      history,
      title: 'Second',
      forkedHistory: '# Earlier\n\nFirst decision',
    });
    expect(markdown.indexOf('First decision')).toBeGreaterThan(-1);
    expect(markdown.indexOf('First decision')).toBeLessThan(markdown.indexOf('# Second'));
    expect(markdown).toContain('Continue from here');
    expect(markdown).not.toContain('File contents not included');

    // Without the text, the export has to say that it is missing.
    expect(buildConversationMarkdown({ history }).markdown).toContain('File contents not included');
  });

  it('counts the earlier history against the budget of the later turns', () => {
    const { markdown, stats } = buildConversationMarkdown({
      history: heavyHistory(12, 8_000),
      forkedHistory: 'x'.repeat(100_000),
    });
    expect(markdown).toContain('x'.repeat(100_000));
    expect(markdown.length).toBeLessThanOrEqual(CONVERSATION_MARKDOWN_MAX_CHARS);
    expect(stats.overBudget).toBe(false);
  });

  it('degrades older turns before recent ones', () => {
    const result = buildConversationMarkdown({
      history: heavyHistory(12, 8_000),
      recentEntryCount: 4,
    });

    /** The `<details>` body following a tool summary. */
    const toolBody = (summary: string): string => {
      const start = result.markdown.indexOf(summary);
      expect(start).toBeGreaterThan(-1);
      const end = result.markdown.indexOf('</details>', start);
      return result.markdown.slice(start, end === -1 ? undefined : end);
    };

    // The newest turn keeps its tool output whole; the oldest one is elided.
    expect(toolBody('Read src/file-11.ts')).not.toContain('characters elided');
    expect(toolBody('Read src/file-0.ts')).toContain('characters elided');
  });

  it('reports overBudget instead of cutting prose that alone exceeds the budget', () => {
    const prose = 'word '.repeat(30_000); // ~150k chars of pure message text
    const result = buildConversationMarkdown({
      history: [entry('user', [textItem(prose)]), entry('assistant', [textItem(prose)])],
    });

    expect(result.stats.overBudget).toBe(true);
    expect(result.markdown.length).toBeGreaterThan(CONVERSATION_MARKDOWN_MAX_CHARS);
    expect(result.markdown.split(prose).length - 1).toBe(2);
  });

  it('applies the same budget to CJK prose using the token estimate', () => {
    // 66k CJK characters is under the character ceiling but ~66k tokens.
    const prose = '这是一段中文对话内容。'.repeat(6_000);
    const result = buildConversationMarkdown({
      history: [entry('user', [textItem(prose)])],
    });

    expect(result.markdown.length).toBeLessThan(CONVERSATION_MARKDOWN_MAX_CHARS);
    expect(result.stats.estimatedTokens).toBeGreaterThan(CONVERSATION_MARKDOWN_MAX_TOKENS);
    expect(result.stats.overBudget).toBe(true);
  });

  it('redacts secrets that appear in terminal output', () => {
    const result = buildConversationMarkdown({
      history: [entry('assistant', [toolCall('Bash', `token ghp_${'a'.repeat(30)} used`, true)])],
    });

    expect(result.markdown).toContain('ghp_***');
    expect(result.markdown).not.toContain(`ghp_${'a'.repeat(30)}`);
  });

  it('fences tool output that itself contains code fences', () => {
    const result = buildConversationMarkdown({
      history: [entry('assistant', [toolCall('Read', '```ts\nconst a = 1;\n```')])],
    });

    expect(result.markdown).toContain('````');
  });

  it('skips system entries and empty turns', () => {
    const result = buildConversationMarkdown({
      history: [
        entry('system', [textItem('system notice')]),
        entry('assistant', []),
        entry('user', [textItem('only this')]),
      ],
    });

    expect(result.markdown).not.toContain('system notice');
    expect(result.stats.entryCount).toBe(1);
  });

  it('pushes prose headings below the turn heading without touching fenced content', () => {
    const body = [
      '# Summary',
      '',
      '```bash',
      '# not a heading',
      '```',
      '',
      '###### already deepest',
    ].join('\n');

    const result = buildConversationMarkdown({ history: [entry('assistant', [textItem(body)])] });

    // `# Summary` would otherwise outrank `## Assistant` and destroy the outline.
    expect(result.markdown).toMatch(/^### Summary$/m);
    expect(result.markdown).not.toMatch(/^# Summary$/m);
    expect(result.markdown).toMatch(/^# not a heading$/m);
    expect(result.markdown).toMatch(/^###### already deepest$/m);
  });

  it('separates rounds and stamps assistant turns with model and working time', () => {
    const firstUser = entry('user', [textItem('first ask')]);
    firstUser.timestamp = '2026-09-08T14:32:00.000Z';
    const reply = entry('assistant', [textItem('first answer')]);
    reply.timestamp = '2026-09-08T14:32:10.000Z';
    reply.endedAt = Date.parse('2026-09-08T14:37:22.000Z');
    reply.permissionWaitMs = 60_000;
    reply.modelInfo = { modelId: 'opus-5', name: 'Opus 5' };
    const secondUser = entry('user', [textItem('second ask')]);
    secondUser.timestamp = '2026-09-08T15:00:00.000Z';

    const result = buildConversationMarkdown({
      history: [firstUser, reply, secondUser],
      source: 'LodyAI/Lody · feat/markdown',
    });

    expect(result.markdown).toMatch(/^## 1 · User · /m);
    // endedAt - timestamp - permissionWaitMs = 312s - 60s
    expect(result.markdown).toMatch(/^## 1 · Assistant · [^\n]*Opus 5 · 4m12s$/m);
    expect(result.markdown).toMatch(/^## 2 · User · /m);
    // One rule closes the header, one opens the second round — and no more.
    expect(result.markdown.match(/^---$/gm)).toHaveLength(2);
    expect(result.markdown).toMatch(/## 1 · Assistant[\s\S]*\n---\n\n## 2 · User/);
    expect(result.markdown).toContain('> LodyAI/Lody · feat/markdown');
    expect(result.markdown).toContain('> Models: Opus 5');
  });

  it('names speakers only when more than one human is in the conversation', () => {
    const solo = entry('user', [textItem('solo ask')]);
    solo.userId = 'user-ada';
    const participants = { 'user-ada': 'Ada', 'user-bo': 'Bo' };

    const soloResult = buildConversationMarkdown({ history: [solo], participants });
    expect(soloResult.markdown).not.toContain('Ada');
    expect(soloResult.markdown).not.toContain('Participants:');

    const ada = entry('user', [textItem('ada ask')]);
    ada.userId = 'user-ada';
    const bo = entry('user', [textItem('bo ask')]);
    bo.userId = 'user-bo';
    const sharedResult = buildConversationMarkdown({ history: [ada, bo], participants });

    expect(sharedResult.markdown).toMatch(/^## 1 · User · Ada · /m);
    expect(sharedResult.markdown).toMatch(/^## 2 · User · Bo · /m);
    expect(sharedResult.markdown).toContain('> Participants: Ada, Bo');
  });

  it('collapses tool calls into one counted per-turn summary before capping thinking', () => {
    const history: SessionHistoryInput[] = [];
    for (let i = 0; i < 20; i += 1) {
      history.push(entry('user', [textItem(`Question ${i}`)]));
      history.push(
        entry('assistant', [
          { type: 'thought', text: `reasoning ${i} `.repeat(12) },
          toolCall(`Read src/file-${i}.ts`, 'x'.repeat(20_000), false, 'Read'),
          toolCall(`Bash ${i}`, 'y'.repeat(20_000), true, 'Bash'),
          textItem(`Answer ${i}`),
        ])
      );
    }

    // Squeezed budget: enough for prose + thinking + a summary, not for tool bodies.
    const result = buildConversationMarkdown({ history, maxChars: 11_000, maxTokens: 100_000 });

    expect(result.stats.toolCallsCollapsed).toBe(true);
    expect(result.stats.thinkingTruncated).toBe(false);
    expect(result.markdown).toContain('2 tool calls (details omitted)');
    expect(result.markdown).toContain('`Bash` ×1 · `Read` ×1');
    // Every turn's reasoning survives the collapse untouched.
    for (let i = 0; i < 20; i += 1) {
      expect(result.markdown).toContain(`reasoning ${i} reasoning ${i}`);
    }
    // The old floor wrote one bold line per call; nothing should reintroduce it.
    expect(result.markdown).not.toContain('- **Read src/file-0.ts**');
  });

  it('caps thinking instead of dropping it when collapsed tool calls still do not fit', () => {
    const history: SessionHistoryInput[] = [];
    for (let i = 0; i < 12; i += 1) {
      history.push(entry('user', [textItem(`Q${i}`)]));
      history.push(
        entry('assistant', [
          { type: 'thought', text: `deliberating ${i} `.repeat(600) },
          toolCall(`Read ${i}`, 'x'.repeat(5_000), false, 'Read'),
          textItem(`A${i}`),
        ])
      );
    }

    const result = buildConversationMarkdown({ history, maxChars: 30_000, maxTokens: 100_000 });

    expect(result.stats.thinkingTruncated).toBe(true);
    // Capped, never gone: the receiving conversation still inherits the reasoning.
    expect(result.markdown).toContain('Thinking (from the original session)');
    expect(result.markdown).toContain('characters elided');
    expect(result.markdown).toContain('deliberating 0 deliberating');
    expect(result.markdown).toContain('deliberating 11 deliberating');
  });

  it('puts an unfinished final turn in the header, not after the transcript', () => {
    const result = buildConversationMarkdown({
      history: [entry('user', [textItem('ask')]), entry('assistant', [textItem('partial')])],
      incompleteFinalResponse: 'The last response was still generating when copied.',
    });

    const notice = result.markdown.indexOf('still generating when copied');
    const firstTurn = result.markdown.indexOf('## 1 · User');
    expect(notice).toBeGreaterThan(-1);
    // A trailing line is read after the transcript it qualifies, which is too late
    // for the agent this export is pasted into.
    expect(notice).toBeLessThan(firstTurn);
    expect(result.markdown).toContain('> **The last response was still generating');
    expect(result.markdown.trimEnd().endsWith('partial')).toBe(true);
  });

  it('puts the trim notice in the header, before anything it describes', () => {
    const result = buildConversationMarkdown({ history: heavyHistory(30, 8_000) });

    const notice = result.markdown.indexOf('Trimmed to fit the copy budget');
    const firstTurn = result.markdown.indexOf('## 1 · User');
    expect(notice).toBeGreaterThan(-1);
    expect(notice).toBeLessThan(firstTurn);
  });

  it('says results are gone when tool calls collapse, not just that they collapsed', () => {
    const result = buildConversationMarkdown({
      history: heavyHistory(20, 8_000),
      maxChars: 9_000,
      maxTokens: 100_000,
    });

    expect(result.stats.toolCallsCollapsed).toBe(true);
    // A collapsed call never reaches the block renderer, so the per-block tallies
    // stay at zero; the notice has to state the loss itself.
    expect(result.markdown).toContain('results and terminal output omitted');
  });

  it('lists referenced files', () => {
    const call = {
      type: 'tool_call',
      toolCallId: 'tool-x',
      title: 'Edit',
      status: 'completed',
      kind: 'edit',
      locations: [{ path: 'src/a.ts' }],
    } as MessageContent;

    const result = buildConversationMarkdown({ history: [entry('assistant', [call])] });

    expect(result.markdown).toContain('## Files referenced (from tool call locations)');
    expect(result.markdown).toContain('`src/a.ts`');
    expect(result.stats.pathsCount).toBe(1);
  });
});

it('records file references without claiming their bytes were copied', () => {
  const file = { type: 'file', fileName: 'context.txt', sizeBytes: 5001 } as MessageContent;
  const result = buildConversationMarkdown({ history: [entry('user', [file])] });
  expect(result.markdown).toContain('context.txt');
  expect(result.markdown).toContain('File contents not included.');
});

it('retains standalone user images without exporting their blob identifiers', () => {
  const image: MessageContent = {
    type: 'image',
    imageId: 'private-blob-id',
    mimeType: 'image/png',
    fileName: 'screenshot.png',
    sizeBytes: 512,
  };
  const { markdown } = buildConversationMarkdown({ history: [entry('user', [image])] });
  expect(markdown).toContain('screenshot.png');
  expect(markdown).toContain('Image contents not included.');
  expect(markdown).not.toContain('private-blob-id');
});

it('retains a reference-only code review prompt and its replies even over budget', () => {
  const ref: MessageContent = {
    type: 'comment_reference',
    source: 'github',
    path: 'src/app.ts',
    lineNumber: 42,
    side: 'deletions',
    authorName: 'Reviewer',
    commentBody: 'Keep **this check**.\n```ts\nvalidate(input);\n```',
    replies: [{ authorName: 'Author', body: 'The replacement must reject invalid input.' }],
  };
  const { markdown, stats } = buildConversationMarkdown({
    history: [entry('user', [ref])],
    maxChars: 20,
    maxTokens: 5,
  });
  expect(markdown).toContain('path="src/app.ts" line="42" side="deletions"');
  expect(markdown).toContain(ref.commentBody);
  expect(markdown).toContain('@Author:');
  expect(markdown).toContain('The replacement must reject invalid input.');
  expect(markdown).toContain('````xml');
  expect(stats.overBudget).toBe(true);
});

const visualAnnotationReference: Extract<MessageContent, { type: 'visual_annotation_reference' }> =
  {
    type: 'visual_annotation_reference',
    source: 'visual_annotation',
    commentId: 'visual-comment-1',
    turnId: 'turn-1',
    body: 'Move this heading closer to the eyebrow.',
    authorName: 'Ada',
    status: 'submitted',
    anchor: {
      version: 1,
      page: {
        url: '/preview',
        pathname: '/preview',
        viewport: {
          width: 960,
          height: 620,
          scrollX: 0,
          scrollY: 0,
          devicePixelRatio: 2,
        },
      },
      click: {
        clientX: 120,
        clientY: 140,
        pageX: 120,
        pageY: 140,
        viewportXRatio: 0.125,
        viewportYRatio: 0.2258064516,
      },
      target: {
        tag: 'h1',
        attributes: { 'data-testid': 'hero-title' },
        text: 'Design reviews should point at pixels.',
        rect: {
          x: 100,
          y: 120,
          width: 480,
          height: 96,
        },
        rectRatio: {
          x: 0.1041666667,
          y: 0.1935483871,
          width: 0.5,
          height: 0.1548387097,
        },
        selector: 'h1[data-testid="hero-title"]',
        xpath: '/html/body/main/h1',
      },
      context: {
        ancestors: [{ tag: 'main', selector: 'main' }],
        nearbyText: ['Preview fixture', 'Design reviews should point at pixels.'],
      },
    },
  };

it('retains a reference-only visual annotation and its target', () => {
  const { markdown, stats } = buildConversationMarkdown({
    history: [entry('user', [visualAnnotationReference])],
    maxChars: 20,
    maxTokens: 5,
  });
  expect(markdown).toContain(visualAnnotationReference.body);
  expect(markdown).toContain('url="/preview" pathname="/preview"');
  expect(markdown).toContain('selector="h1[data-testid=&quot;hero-title&quot;]"');
  expect(markdown).toContain('viewport-x-ratio="0.125"');
  expect(markdown).toContain('Target text: Design reviews should point at pixels.');
  expect(markdown).toContain('Preview fixture');
  expect(stats.overBudget).toBe(true);
});
