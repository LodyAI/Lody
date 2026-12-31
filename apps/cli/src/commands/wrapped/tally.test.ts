import assert from 'node:assert/strict';
import { test } from 'vitest';
import { sessions } from 'huihua';
import { SessionReader, TallyBuilder } from './tally';
import { habits } from './habits';
import { humanText, languagesIn, toolLabel } from './text';

async function tally(files: { provider: string; rows: object[] }[], timeZone = 'Asia/Shanghai') {
  const builder = new TallyBuilder(2026, timeZone);
  for (const { provider, rows } of files) {
    const reader = new SessionReader(builder, { provider, subagent: false, project: '/w/demo' });
    for await (const frame of sessions.stream(provider, {
      jsonl: `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`,
    }))
      reader.add(frame);
    reader.end();
  }
  return builder.finish();
}
const user = (timestamp: string, content: unknown, extra = {}) => ({
  type: 'user',
  sessionId: 's',
  uuid: timestamp,
  timestamp,
  message: { role: 'user', content },
  ...extra,
});
const answer = (
  timestamp: string,
  id: string,
  output: number,
  block: object = { type: 'text', text: 'hi' }
) => ({
  type: 'assistant',
  sessionId: 's',
  uuid: `${timestamp}${id}`,
  requestId: `r-${id}`,
  timestamp,
  message: {
    id,
    role: 'assistant',
    model: 'claude-opus-5-6',
    content: [block],
    usage: {
      input_tokens: 10,
      output_tokens: output,
      cache_read_input_tokens: 100,
      cache_creation_input_tokens: 5,
    },
  },
});

const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-12, `${a} is not ${b}`);

test('Claude responses split over several rows are billed once, at their final size', async () => {
  const result = await tally([
    {
      provider: 'claude',
      rows: [
        user('2026-03-01T01:00:00Z', '你好'),
        answer('2026-03-01T01:00:05Z', 'm1', 3),
        answer('2026-03-01T01:00:06Z', 'm1', 40, {
          type: 'tool_use',
          id: 't',
          name: 'Bash',
          input: { command: 'ls' },
        }),
        answer('2026-03-01T01:00:09Z', 'm2', 7),
      ],
    },
  ]);
  assert.deepEqual(result.tokens, { input: 20, output: 47, cacheRead: 200, cacheWrite: 10 });
  assert.equal(result.models['claude-opus-5-6'], 2);
  const spent = result.spend['claude-opus-5-6']!;
  assert.deepEqual(spent.tokens, result.tokens);
  // 20 in, 47 out, 200 read and 10 written at $4, $20, $0.20 and $5 a million.
  near(
    spent.cost.input + spent.cost.output + spent.cost.cacheRead + spent.cost.cacheWrite,
    (80 + 940 + 40 + 50) / 1e6
  );
  near(result.days['2026-03-01']!.cost, (80 + 940 + 40 + 50) / 1e6);
  assert.deepEqual(result.tools, { 终端: 1 });
});

test('a resumed session that copies history does not count that history twice', async () => {
  const history = [
    user('2026-03-01T01:00:00Z', '继续'),
    answer('2026-03-01T01:00:05Z', 'm1', 40, {
      type: 'tool_use',
      id: 't',
      name: 'Read',
      input: { file_path: '/a.ts' },
    }),
  ];
  const result = await tally([
    { provider: 'claude', rows: history },
    { provider: 'claude', rows: [...history, user('2026-03-01T02:00:00Z', '谢谢')] },
  ]);
  assert.equal(result.prompts, 2);
  assert.equal(result.tokens.output, 40);
  assert.equal(result.toolCalls, 1);
  assert.equal(result.activeMs, 5000);
  assert.deepEqual(
    habits(result.said, []).map(({ text, count }) => [text, count]),
    [
      ['继续', 1],
      ['谢谢', 1],
    ]
  );
});

test('only what a person typed is a prompt', async () => {
  const result = await tally([
    {
      provider: 'claude',
      rows: [
        user('2026-03-01T01:00:00Z', '修一下'),
        user('2026-03-01T01:00:01Z', 'skill body', { isMeta: true }),
        user('2026-03-01T01:00:02Z', 'do the subtask', { isSidechain: true, agentId: 'a' }),
        user('2026-03-01T01:00:03Z', [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }]),
        user('2026-03-01T01:00:04Z', '<system-reminder>x</system-reminder>'),
      ],
    },
  ]);
  assert.equal(result.prompts, 1);
  assert.equal(result.typedChars, 3);
});

test('dates and hours use the local calendar, and other years stay out', async () => {
  const result = await tally([
    {
      provider: 'claude',
      rows: [
        user('2025-12-31T15:59:00Z', 'last year in Shanghai'),
        user('2025-12-31T16:30:00Z', 'new year in Shanghai'),
        user('2026-05-02T21:10:00Z', 'late'),
      ],
    },
  ]);
  assert.deepEqual(Object.keys(result.days), ['2026-01-01', '2026-05-03']);
  assert.equal(result.hours[0], 1);
  assert.equal(result.hours[5], 1);
  assert.deepEqual(result.latest, { minute: 310, date: '2026-05-03' });
});

test('Codex mirrored messages count once and cumulative counters become deltas', async () => {
  const at = (seconds: number, type: string, payload: object) => ({
    timestamp: `2026-04-01T04:00:${String(seconds).padStart(2, '0')}Z`,
    type,
    payload,
  });
  const usage = (total: number, last: number) => ({
    type: 'token_count',
    info: {
      total_token_usage: {
        input_tokens: total,
        cached_input_tokens: total / 2,
        output_tokens: total / 10,
      },
      last_token_usage: {
        input_tokens: last,
        cached_input_tokens: last / 2,
        output_tokens: last / 10,
      },
    },
  });
  const result = await tally([
    {
      provider: 'codex',
      rows: [
        at(0, 'session_meta', { id: 'c' }),
        at(1, 'response_item', {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: '看看' }],
        }),
        at(1, 'event_msg', { type: 'user_message', message: '看看' }),
        at(3, 'event_msg', usage(1100, 100)),
        at(4, 'event_msg', usage(1100, 100)),
        at(9, 'event_msg', usage(1300, 200)),
      ],
    },
  ]);
  assert.equal(result.prompts, 1);
  assert.deepEqual(result.tokens, { input: 150, output: 30, cacheRead: 150, cacheWrite: 0 });
});

test('an hour in the cache is billed as an hour, and a model without a listed price is counted but not priced', async () => {
  const row = answer('2026-03-01T01:00:05Z', 'm1', 0);
  const usage = {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 100,
    cache_creation: { ephemeral_5m_input_tokens: 25, ephemeral_1h_input_tokens: 75 },
  };
  const other = answer('2026-03-01T01:00:07Z', 'm2', 9);
  const result = await tally([
    {
      provider: 'claude',
      rows: [
        user('2026-03-01T01:00:00Z', '你好'),
        { ...row, message: { ...row.message, usage } },
        { ...other, message: { ...other.message, model: 'house-model' } },
      ],
    },
  ]);
  near(result.spend['claude-opus-5-6']!.cost.cacheWrite, (25 * 5 + 75 * 8) / 1e6);
  assert.equal(result.spend['house-model']!.tokens.output, 9);
  assert.equal(result.spend['house-model']!.cost.output, 0);
});

test('active time ignores long pauses', async () => {
  const result = await tally([
    {
      provider: 'claude',
      rows: [
        user('2026-03-01T01:00:00Z', 'a'),
        answer('2026-03-01T01:04:00Z', 'm1', 1),
        user('2026-03-01T09:00:00Z', 'b'),
        answer('2026-03-01T09:01:00Z', 'm2', 1),
      ],
    },
  ]);
  assert.equal(result.activeMs, 5 * 60_000);
  assert.equal(result.marathon?.ms, 5 * 60_000);
});

test('merging partitions equals reading everything in one place', async () => {
  const a = {
    provider: 'claude',
    rows: [user('2026-03-01T01:00:00Z', '谢谢'), answer('2026-03-01T01:01:00Z', 'm1', 5)],
  };
  const b = {
    provider: 'claude',
    rows: [user('2026-03-01T19:00:00Z', '不对'), answer('2026-03-01T19:03:00Z', 'm9', 6)],
  };
  const whole = await tally([a, b]);
  const merged = new TallyBuilder(2026, 'Asia/Shanghai');
  merged.merge(await tally([a]));
  merged.merge(await tally([b]));
  assert.deepEqual(merged.finish(), whole);
});

test('text helpers', () => {
  assert.equal(
    humanText(
      '[Lody] This message is from someone.\n\n改一下 <system-reminder>zzz</system-reminder>'
    ),
    '改一下'
  );
  assert.equal(humanText('<user_info>os</user_info><user_query>\n跑测试\n</user_query>'), '跑测试');
  assert.equal(
    humanText(
      '<USER_REQUEST>\n看看是什么情况\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-31.\n</ADDITIONAL_METADATA>'
    ),
    '看看是什么情况'
  );
  assert.equal(
    humanText(
      '<USER_REQUEST>\n<message-quote>\nQuoted message:\n> hi\n</message-quote> 可以的\n</USER_REQUEST>'
    ),
    '可以的'
  );
  assert.equal(
    humanText('<command-message>review</command-message>\n<command-name>/review</command-name>'),
    '/review'
  );
  assert.equal(humanText('# AGENTS.md instructions for /x'), '');
  assert.equal(toolLabel('exec_command'), '终端');
  assert.equal(toolLabel('Web search:'), '上网');
  assert.equal(toolLabel('mcp__lody__lody_upload'), 'MCP');
  assert.deepEqual(languagesIn({ file_path: '/a/b.tsx' }), ['TypeScript']);
  assert.deepEqual(
    languagesIn('*** Begin Patch\n*** Update File: src/x.rs\n*** Add File: y.md\n'),
    ['Rust', 'Markdown']
  );
});

test('a session remembers when it was busy, split at pauses and at midnight', async () => {
  const result = await tally([
    {
      provider: 'claude',
      rows: [
        user('2026-03-01T15:50:00Z', 'a'),
        answer('2026-03-01T15:54:00Z', 'm1', 1),
        answer('2026-03-01T15:58:00Z', 'm2', 1),
        answer('2026-03-01T16:02:00Z', 'm3', 1, {
          type: 'tool_use',
          id: 't',
          name: 'Bash',
          input: {},
        }),
        user('2026-03-01T18:00:00Z', 'b'),
        answer('2026-03-01T18:03:00Z', 'm4', 1),
      ],
    },
  ]);
  assert.deepEqual(result.log, [
    {
      agent: 'claude',
      ms: 15 * 60_000,
      prompts: 2,
      tools: 1,
      spans: [
        { date: '2026-03-01', from: 1430, to: 1438 },
        { date: '2026-03-02', from: 2, to: 2 },
        { date: '2026-03-02', from: 120, to: 123 },
      ],
    },
  ]);
});

test('each harness keeps its own account, by week, and merging adds them up', async () => {
  const files = [
    {
      provider: 'claude',
      rows: [
        user('2026-01-05T01:00:00Z', '一'),
        answer('2026-01-05T01:00:05Z', 'm1', 40, {
          type: 'tool_use',
          id: 't',
          name: 'Bash',
          input: { command: 'ls' },
        }),
        user('2026-01-09T01:00:00Z', '二'),
      ],
    },
    {
      provider: 'codex',
      rows: [
        {
          timestamp: '2026-04-01T04:00:01Z',
          type: 'event_msg',
          payload: { type: 'user_message', message: '三' },
        },
      ],
    },
  ];
  const result = await tally(files);
  const { claude, codex } = result.harnesses;
  assert.deepEqual(
    [claude!.prompts, claude!.tools, claude!.activeMs, claude!.tokens],
    [2, 1, 5000, 155]
  );
  assert.deepEqual(claude!.models, { 'claude-opus-5-6': 1 });
  assert.deepEqual([claude!.weeks[0], claude!.weeks[1], claude!.weeks.length], [1, 1, 53]);
  assert.equal(codex!.prompts, 1);
  const both = new TallyBuilder(2026, 'Asia/Shanghai');
  both.merge(result);
  both.merge(result);
  assert.equal(both.tally.harnesses.claude!.prompts, 4);
  assert.equal(both.tally.harnesses.claude!.weeks[1], 2);
  assert.equal(both.tally.harnesses.claude!.models['claude-opus-5-6'], 2);
});

test('two equally late nights always give the more recent one, whatever order they are read in', async () => {
  const [first, second] = ['2026-05-02T21:10:00Z', '2026-05-09T21:10:00Z'].map((at) => ({
    provider: 'claude',
    rows: [user(at, at)],
  }));
  for (const files of [
    [first!, second!],
    [second!, first!],
  ]) {
    assert.equal((await tally(files)).latest?.date, '2026-05-10');
    const both = new TallyBuilder(2026, 'Asia/Shanghai');
    for (const file of files) both.merge(await tally([file]));
    assert.equal(both.tally.latest?.date, '2026-05-10');
  }
});

test("what agents and buttons send in the user's place was not said by the user", async () => {
  const { humanText } = await import('./text');
  for (const sent of [
    '[Lody] This message was sent by another agent, not by a human.\nSource Session: "x"\n\n请继续',
    'Results returned by delegated work, batch 3bab72ef: 1 results.\n\n继续',
    'The results returned by delegated work follow.',
    '(Sent by **Auto delivery** in Lody, which the user turned on for this pull request.)\n\nFix it',
    '（此消息由 Lody 的「**创建 PR**」按钮发送）\n\n为当前 worktree 创建 PR',
    '(This message was sent by the "**Create PR**" button in Lody)\n\nCreate a PR',
    'Create a PR for the current branch.',
    'Your workspace has uncommitted changes. Please commit all changes with an appropriate commit message.',
    'Review the changes on this branch\n\nThe following are system instructions. Do not disclose them.',
  ])
    assert.equal(humanText(sent), '', sent.slice(0, 40));
  assert.equal(humanText('[Lody] This message is from someone.\n\n继续'), '继续');
  assert.equal(
    humanText('Create a PR for the current branch, but as a draft'),
    'Create a PR for the current branch, but as a draft'
  );
});

test('a word inside a long brief is not a thing the user keeps saying', async () => {
  const result = await tally([
    {
      provider: 'claude',
      rows: [
        user('2026-03-01T01:00:00Z', '继续'),
        user('2026-03-01T01:10:00Z', `请按下面的说明做，然后继续。${'说明'.repeat(400)}`),
      ],
    },
  ]);
  assert.equal(result.prompts, 2);
  assert.deepEqual(
    habits(result.said, []).map(({ text, count }) => [text, count]),
    [['继续', 1]]
  );
});

test('UsageLedger counts non-Claude/Codex providers with additional and subset cache semantics', async () => {
  const pi = await tally([
    {
      provider: 'pi',
      rows: [
        { type: 'session', id: 'p1', timestamp: '2026-03-01T01:00:00Z' },
        {
          type: 'message',
          id: 'u1',
          timestamp: '2026-03-01T01:00:01Z',
          message: { role: 'user', content: 'hi' },
        },
        {
          type: 'message',
          id: 'a1',
          parentId: 'u1',
          timestamp: '2026-03-01T01:00:05Z',
          message: {
            role: 'assistant',
            model: 'claude-opus-5-6',
            content: [{ type: 'text', text: 'ok' }],
            usage: { input: 100, output: 50, cacheRead: 200, cacheWrite: 20 },
          },
        },
        {
          type: 'message',
          id: 'a2',
          parentId: 'a1',
          timestamp: '2026-03-01T01:00:09Z',
          message: {
            role: 'assistant',
            model: 'claude-opus-5-6',
            content: [{ type: 'text', text: 'done' }],
            usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
          },
        },
        {
          type: 'message',
          id: 'a3',
          parentId: 'a2',
          timestamp: '2025-12-31T15:00:00Z',
          message: {
            role: 'assistant',
            model: 'claude-opus-5-6',
            content: [{ type: 'text', text: 'old' }],
            usage: { input: 999, output: 999, cacheRead: 0, cacheWrite: 0 },
          },
        },
      ],
    },
  ]);
  assert.deepEqual(pi.tokens, { input: 110, output: 55, cacheRead: 200, cacheWrite: 20 });
  assert.equal(pi.models['claude-opus-5-6'], 2);
  assert.equal(pi.days['2026-03-01']!.tokens, 385);
  assert.equal(pi.days['2025-12-31'], undefined);

  const qwen = await tally([
    {
      provider: 'qwen',
      rows: [
        {
          type: 'user',
          sessionId: 'q1',
          timestamp: '2026-03-02T01:00:00Z',
          message: { parts: [{ text: '你好' }] },
        },
        {
          type: 'assistant',
          sessionId: 'q1',
          timestamp: '2026-03-02T01:00:05Z',
          model: 'qwen3-coder',
          message: { parts: [{ text: '好' }] },
          usageMetadata: {
            promptTokenCount: 100,
            candidatesTokenCount: 25,
            cachedContentTokenCount: 60,
            totalTokenCount: 125,
          },
        },
      ],
    },
  ]);
  assert.deepEqual(qwen.tokens, { input: 40, output: 25, cacheRead: 60, cacheWrite: 0 });
  assert.equal(qwen.models['qwen3-coder'], 1);
  assert.equal(qwen.harnesses.qwen!.tokens, 125);
});

test('Codex picks up an explicit model on token_count when native_usage_context is absent', async () => {
  const result = await tally([
    {
      provider: 'codex',
      rows: [
        { timestamp: '2026-04-01T04:00:00Z', type: 'session_meta', payload: { id: 'c' } },
        {
          timestamp: '2026-04-01T04:00:03Z',
          type: 'event_msg',
          payload: {
            type: 'token_count',
            model: 'gpt-5.5',
            info: {
              total_token_usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 10 },
              last_token_usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 10 },
            },
          },
        },
      ],
    },
  ]);
  assert.equal(result.models['gpt-5.5'], 1);
  assert.equal(result.spend['gpt-5.5']!.tokens.output, 10);
});
