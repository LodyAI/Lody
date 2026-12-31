import assert from 'node:assert/strict';
import { test } from 'vitest';
import { buildReport } from './build';
import { demoTally } from './demo';
import { parseOptions } from './options';
import { cutOf, legends, personaOf, streakOf } from './persona';
import { TallyBuilder } from './tally';
import { displayWidth, renderExplorer, renderSummary } from './tui';

test('a streak survives month ends and picks the longest run', () => {
  assert.deepEqual(
    streakOf(['2026-03-02', '2026-02-27', '2026-02-28', '2026-03-01', '2026-05-01', '2026-05-02']),
    { days: 4, from: '2026-02-27', to: '2026-03-02' }
  );
  assert.equal(streakOf([]).days, 0);
});

test('the seal names the least ordinary trait', () => {
  const year = (change: (tally: ReturnType<TallyBuilder['finish']>) => void) => {
    const { tally } = new TallyBuilder(2026, 'UTC');
    tally.prompts = 100;
    tally.typedChars = 5000;
    tally.hours[14] = 100;
    tally.weekdays[2] = 100;
    change(tally);
    return personaOf(tally, { days: 3, from: '', to: '' }).text;
  };
  assert.equal(
    year(() => {}),
    '知行合一'
  );
  assert.equal(
    year((tally) => {
      tally.said = { go: { 继续: { count: 30, days: [] } } };
    }),
    '再接再厉'
  );
  assert.equal(
    year((tally) => {
      tally.hours[14] = 40;
      tally.hours[1] = 60;
    }),
    '不夜之人'
  );
  assert.equal(
    year((tally) => {
      tally.typedChars = 600;
    }),
    '一字千金'
  );
  assert.equal(
    year((tally) => {
      tally.said = { go: { 继续: { count: 30, days: [] } } };
      tally.prompts = 5;
    }),
    '知行合一'
  );
});

test('every text a seal can get is four characters and unique', () => {
  assert.ok(legends.length >= 40, String(legends.length));
  assert.equal(new Set(legends).size, legends.length);
  for (const seal of legends) {
    assert.equal([...seal].length, 4, seal);
  }
});

test('people alike in one trait still get different texts, and a year keeps its own as it grows', () => {
  const textOf = (owner: string, busiest = '2026-05-09', prompts = 100) => {
    const { tally } = new TallyBuilder(2026, 'UTC');
    tally.prompts = prompts;
    tally.typedChars = prompts * 50;
    tally.hours[14] = prompts;
    tally.weekdays[2] = prompts;
    tally.said = { go: { 继续: { count: prompts * 0.4, days: [] } } };
    tally.days = { [busiest]: { prompts: prompts / 2, tools: 0, tokens: 0, cost: 0 } };
    return personaOf(tally, { days: 3, from: '', to: '' }, owner).text;
  };
  assert.equal(
    new Set(Array.from({ length: 28 }, (_, index) => textOf(`/Users/${index}`))).size,
    4
  );
  // Neither more prompts nor a new busiest day may change a seal that has already been shown.
  for (const owner of ['/Users/a', '/Users/b', '/home/c'])
    assert.equal(textOf(owner, '2026-12-25', 100), textOf(owner, '2026-12-29', 400));
});

test('how a seal is cut follows from the year', () => {
  const cut = (change: (tally: ReturnType<TallyBuilder['finish']>) => void, days = 3) => {
    const { tally } = new TallyBuilder(2026, 'UTC');
    tally.prompts = 100;
    tally.typedChars = 5000;
    tally.toolCalls = 500;
    tally.sessions = { claude: 20, codex: 5 };
    change(tally);
    return cutOf(tally, { days, from: '', to: '' }).id;
  };
  assert.equal(
    cut(() => {}),
    'han'
  );
  assert.equal(
    cut(() => {}, 30),
    'qin'
  );
  assert.equal(
    cut((tally) => {
      tally.typedChars = 40_000;
    }),
    'yuan'
  );
  assert.equal(
    cut((tally) => {
      tally.toolCalls = 9000;
    }),
    'xi'
  );
  assert.equal(
    cut((tally) => {
      tally.sessions = { claude: 20, codex: 19 };
    }),
    'mixed'
  );
  assert.equal(
    cut((tally) => {
      tally.sessions = { claude: 40 };
    }),
    'round'
  );
  assert.equal(buildReport(demoTally(2026), { year: 2026, cut: '元朱文' }).report.cut.id, 'yuan');
  assert.equal(parseOptions(['--cut', '朱白相间']).cut, '朱白相间');
  assert.throws(() => parseOptions(['--cut', '激光']), /刻法/);
});

test('project names never reach the report', () => {
  const tally = demoTally(2026);
  tally.projects = { '/home/me/secret-client': 4 };
  const { report } = buildReport(tally, { year: 2026 });
  assert.equal(report.totals.projects, 1);
  assert.ok(!JSON.stringify(report).includes('secret-client'));
});

test('options', () => {
  assert.equal(parseOptions([], new Date(2027, 0, 3)).year, 2026);
  assert.equal(parseOptions([], new Date(2026, 11, 29)).year, 2026);
  assert.equal(parseOptions(['--no-open']).open, false);
  assert.equal(parseOptions([]).tui, true);
  assert.equal(parseOptions(['--no-tui']).tui, false);
  assert.throws(() => parseOptions(['--seal', 'abc']), /汉字/);
  assert.throws(() => parseOptions(['--seal', '一二三四五']), /汉字/);
  assert.throws(() => parseOptions(['--timezone', 'Mars/Base']), /时区/);
});

test('the busiest day is laid out as lanes, longest first, without other days', () => {
  const { tally } = new TallyBuilder(2026, 'UTC');
  tally.sessions = { claude: 2, codex: 1 };
  tally.days = {
    '2026-05-01': { prompts: 9, tools: 0, tokens: 0, cost: 0 },
    '2026-05-02': { prompts: 3, tools: 0, tokens: 0, cost: 0 },
  };
  const span = (date: string, from: number, to: number) => ({ date, from, to });
  tally.log = [
    { agent: 'codex', ms: 1, prompts: 2, tools: 0, spans: [span('2026-05-01', 60, 90)] },
    {
      agent: 'claude',
      ms: 9,
      prompts: 7,
      tools: 4,
      spans: [span('2026-04-30', 0, 900), span('2026-05-01', 10, 50), span('2026-05-01', 70, 130)],
    },
    { agent: 'claude', ms: 5, prompts: 3, tools: 0, spans: [span('2026-05-02', 1, 2)] },
  ];
  const { report } = buildReport(tally, { year: 2026 });
  assert.deepEqual(report.bigDay, {
    date: '2026-05-01',
    sessions: 2,
    lanes: [
      {
        agent: 'claude',
        spans: [
          [10, 50],
          [70, 130],
        ],
      },
      { agent: 'codex', spans: [[60, 90]] },
    ],
  });
  assert.deepEqual(
    report.longest.map((session) => [session.date, session.ms]),
    [
      ['2026-04-30', 9],
      ['2026-05-02', 5],
      ['2026-05-01', 1],
    ]
  );
});

test('money is only counted for models with a listed price, and says which kind of token it went on', () => {
  const tally = demoTally(2026);
  const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  tally.spend = {
    'claude-opus-5-5': {
      tokens: { ...zero, output: 2e6 },
      cost: { ...zero, output: 40 },
      uncached: 40,
    },
    'claude-sonnet-5-5': {
      tokens: { ...zero, output: 5e6 },
      cost: { ...zero, output: 50 },
      uncached: 60,
    },
    'house-model': { tokens: { ...zero, output: 9e6 }, cost: { ...zero }, uncached: 0 },
  };
  tally.models = { 'claude-opus-5-5': 3, 'claude-sonnet-5-5': 2, 'house-model': 1 };
  const { spend, models } = buildReport(tally, { year: 2026 }).report;
  assert.equal(spend.cost, 90);
  assert.equal(spend.uncached, 100);
  assert.equal(spend.tokens, 7e6);
  assert.deepEqual(spend.kinds, { ...zero, output: 90 });
  assert.equal(models.find((model) => model.name === 'claude-sonnet-5-5')?.cost, 50);
  assert.equal(models.find((model) => model.name === 'house-model')?.cost, null);
});

test('what the seal says comes from the year alone: the page is given one text and no others', () => {
  const { report } = buildReport(demoTally(2026), { year: 2026 });
  assert.ok(!('choices' in report));
});

test('renderSummary keeps long seal interpretations and punchlines intact at 80 columns', () => {
  const { report: demo } = buildReport(demoTally(2026), { year: 2026, demo: true });
  const meta = { color: false, lang: 'en' as const, columns: 80, linkLength: 500, opened: false };

  const demoEn = renderSummary(demo, meta);
  assert.ok(!demoEn.includes('…'), demoEn);
  const demoZh = renderSummary(demo, { ...meta, lang: 'zh' });
  assert.ok(!demoZh.includes('…'), demoZh);

  const longPersonas = [
    {
      id: 'balanced' as const,
      text: '知行合一',
      value: 0,
      expected: '“Thought and action as one” — Said what needed saying, and shipped it',
    },
    {
      id: 'night' as const,
      text: '不夜之人',
      value: 45,
      expected: '“One who never sleeps” — 45% of your prompts landed between 11 PM and 5 AM',
    },
    {
      id: 'streak' as const,
      text: '水滴石穿',
      value: 120,
      expected: '“Drops wear through stone” — 120 straight days without breaking the streak',
    },
    {
      id: 'marathon' as const,
      text: '锲而不舍',
      value: 1145,
      expected: '“Relentless persistence” — Your longest session ran for 114.5 hours',
    },
    {
      id: 'picky' as const,
      text: '精益求精',
      value: 478,
      expected: '“Always striving for better” — Sent work back 478 times until it felt right',
    },
    {
      id: 'verbose' as const,
      text: '千言万语',
      value: 420,
      expected: '“A thousand words poured out” — 420 characters per prompt on average',
    },
    {
      id: 'hands' as const,
      text: '大兴土木',
      value: 95,
      expected: '“Building on a grand scale” — 95 tool calls for every prompt you sent',
    },
  ];

  for (const { id, text, value, expected } of longPersonas) {
    const report = {
      ...demo,
      persona: { id, text, value, reason: '' },
      longest: [
        { agent: 'claude', date: '2026-11-07', ms: 114.5 * 3_600_000, prompts: 40, tools: 1932 },
      ],
    };
    const out = renderSummary(report, meta);
    assert.ok(out.includes(expected), `${id}: missing full text in:\n${out}`);
    assert.ok(out.includes('Longest session ran 114.5 hours.'), `${id}: missing full punchline`);
    assert.ok(!out.includes('…'), `${id}: unexpected ellipsis in:\n${out}`);
    for (const line of out.split('\n')) {
      if (
        line.startsWith('  ╭') ||
        line.startsWith('  ╰') ||
        (line.startsWith('  │') && line.endsWith('│'))
      ) {
        assert.equal(displayWidth(line), 78, `${id}: misaligned box line: ${line}`);
      }
    }
  }

  // Wide layout still keeps the seal text aligned beside stats.
  const marathon = {
    ...demo,
    persona: { id: 'marathon' as const, text: '锲而不舍', value: 1145, reason: '' },
  };
  const wideOut = renderSummary(marathon, { ...meta, columns: 120 });
  const sealRow = wideOut.split('\n').find((line) => line.includes('┌──────┐'))!;
  assert.ok(displayWidth(sealRow) <= 120, `wide seal row overflowed: ${displayWidth(sealRow)}`);
  assert.ok(sealRow.includes('Sessions'), 'wide layout should place stats beside seal');

  // Interactive explorer still bounds every line to terminal width.
  const explorer = renderExplorer(marathon, meta, 30, { date: '2026-11-07', metric: 'prompts' });
  for (const line of explorer.split('\r\n')) {
    assert.ok(displayWidth(line) <= 80, `explorer line overflowed 80 cols: ${line}`);
  }
});
