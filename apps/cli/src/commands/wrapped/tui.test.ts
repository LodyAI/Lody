import assert from 'node:assert/strict';
import { test } from 'vitest';
import { buildReport } from './build';
import { calendar, move, type Selection } from './calendar';
import { demoTally } from './demo';
import { TallyBuilder } from './tally';
import {
  createStyle,
  displayWidth,
  ProgressView,
  renderBanner,
  renderDetails,
  renderExplorer,
  renderSeal,
  renderSummary,
  stripAnsi,
} from './tui';

test('displayWidth handles ASCII, CJK wide chars, and ANSI/OSC-8 escapes', () => {
  assert.equal(displayWidth('hello'), 5);
  assert.equal(displayWidth('岁印'), 4);
  assert.equal(displayWidth('「继续」'), 8);
  assert.equal(displayWidth('\x1b[38;2;208;68;48m岁印\x1b[0m'), 4);
  assert.equal(displayWidth('\x1b]8;;https://lody.ai/zh/\x07lody.ai\x1b]8;;\x07'), 7);
});

test('renderBanner aligns every row and renders dynamic year and ganzhi', () => {
  const plain = renderBanner(2026, createStyle(false));
  assert.equal(plain.length, 6);
  assert.equal(new Set(plain.map(displayWidth)).size, 1);
  assert.ok(plain.join('\n').includes('二〇'));
  assert.ok(plain.join('\n').includes('二六'));
  assert.ok(plain.join('\n').includes('丙午'));
  const shimmer = renderBanner(2026, createStyle(true), 12);
  assert.equal(new Set(shimmer.map(displayWidth)).size, 1);
});

test('renderSeal respects traditional order and white vs red cut styles', () => {
  const plain = createStyle(false);
  assert.deepEqual(renderSeal('再接再厉', 'han', plain), [
    '┌──────┐',
    '│ 再再 │',
    '│ 厉接 │',
    '└──────┘',
  ]);
  const colored = createStyle(true);
  assert.ok(renderSeal('再接再厉', 'han', colored)[1]!.includes('\x1b[48;2;186;48;34m'));
  assert.ok(!renderSeal('再接再厉', 'yuan', colored)[1]!.includes('\x1b[48;2;186;48;34m'));
  assert.equal(renderSeal('印', 'han', plain).length, 4);
});

test('renderSummary aligns box borders across CJK rows and handles empty/demo/unreadable states', () => {
  const demo = buildReport(demoTally(2026), { year: 2026, demo: true, unreadable: 2 }).report;
  const output = renderSummary(demo, {
    color: false,
    columns: 80,
    linkLength: 728,
    opened: false,
    elapsedMs: 420,
    cached: 120,
    read: 5,
  });
  assert.ok(!/\x1b\[/.test(output));
  assert.ok(output.includes('示例数据'));
  assert.ok(output.includes('缓存 120 / 125'));
  assert.ok(!output.includes('·'));
  assert.ok(output.includes('有 2 个文件没能完整读取'));
  assert.ok(output.includes('灯墙'));
  assert.ok(output.includes('🪼 Lody / 岁印  2026 年度报告'));
  assert.ok(output.includes('一个工作区，驾驭所有 Coding Agent'));
  assert.ok(output.includes('https://lody.ai/zh/'));
  assert.ok(output.includes('嘴边'));
  assert.ok(output.includes('你说 1 个字'));

  const extractBox = (text: string, which = 0) => {
    const all = text.split('\n').map(stripAnsi);
    const starts = all.flatMap((line, i) => (line.startsWith('  ╭') ? [i] : []));
    const ends = all.flatMap((line, i) => (line.startsWith('  ╰') ? [i] : []));
    return all.slice(starts[which]!, ends[which]! + 1);
  };
  const boxRows = extractBox(output, 0);
  assert.ok(boxRows.length >= 10);
  assert.equal(new Set(boxRows.map(displayWidth)).size, 1);
  const lodyBox = extractBox(output, 1);
  assert.ok(lodyBox.length >= 3);
  assert.equal(new Set(lodyBox.map(displayWidth)).size, 1);

  // Colored output keeps exact visual width alignment on both cards.
  const colored = renderSummary(demo, {
    color: true,
    columns: 80,
    linkLength: 728,
    opened: true,
    elapsedMs: 1250,
    cached: 0,
    read: 40,
  });
  assert.equal(new Set(extractBox(colored, 0).map(displayWidth)).size, 1);
  assert.equal(new Set(extractBox(colored, 1).map(displayWidth)).size, 1);

  // Minimal empty report renders cleanly without crashing.
  const empty = buildReport(new TallyBuilder(2026, 'UTC').finish(), { year: 2026 }).report;
  const minimal = renderSummary(empty, {
    color: false,
    columns: 50,
    linkLength: 42,
    opened: false,
  });
  assert.ok(minimal.includes('🪼 Lody / 岁印  2026 年度报告'));
  assert.ok(!minimal.includes('嘴边'));
});

test('ProgressView spans terminal width, shows real speed without middot or elapsed label, and restores cursor', async () => {
  const chunks: string[] = [];
  const stream = {
    isTTY: true,
    columns: 100,
    write(chunk: string) {
      chunks.push(chunk);
      return true;
    },
  } as unknown as NodeJS.WriteStream;
  const view = new ProgressView(stream, 2026, false);
  view.update({ stage: 'scan', done: 0, total: 0 });
  view.update({ stage: 'read', done: 1000, total: 1200, cached: 1000, missed: 200 });
  await new Promise((resolve) => setTimeout(resolve, 250));
  view.update({ stage: 'read', done: 1100, total: 1200, cached: 1000, missed: 200 });
  const lastFrame = stripAnsi(chunks.at(-1)!);
  assert.ok(!lastFrame.includes('·'));
  assert.ok(!lastFrame.includes('已用'));
  assert.match(lastFrame, /个\/s/);
  assert.ok(lastFrame.includes('缓存 1,000'));
  assert.ok(lastFrame.includes('重读 200'));
  assert.ok(lastFrame.includes('锲而不舍，金石可镂'));
  assert.ok(lastFrame.includes('Powered by Lody'));
  const barLine = lastFrame.split('\n').find((line) => line.trim().startsWith('━'))!;
  assert.equal(displayWidth(barLine.trim()), 96);
  view.finish();
  assert.ok(chunks.at(-1)!.includes('\x1b[?25h'));
});

test('the calendar includes every day, even a leap year spanning 54 weeks', () => {
  const report = buildReport(demoTally(2040), { year: 2040 }).report;
  const grid = calendar(report, 112, createStyle(false), { date: '2040-12-31', metric: 'prompts' });
  assert.equal(grid.length, 9);
  assert.equal(
    grid
      .slice(2)
      .join('')
      .match(/[⋅░▒▓█◆]/gu)?.length,
    366
  );
  assert.ok(grid[2]!.trimEnd().endsWith('◆'));
  assert.ok(/^日  [⋅░▒▓█]/u.test(grid[8]!));
  assert.ok(grid.every((row) => displayWidth(row) <= 112));
});

test('date navigation clamps to month and year, cycles all four measures', () => {
  const first = { date: '2024-01-01', metric: 'prompts' } as const;
  assert.deepEqual(move(first, 'up'), first);
  assert.equal(move(first, 'right').date, '2024-01-08');
  assert.equal(move({ ...first, date: '2024-01-31' }, ']').date, '2024-02-29');
  assert.equal(move({ ...first, date: '2026-03-31' }, '[').date, '2026-02-28');
  assert.equal(move({ ...first, date: '2026-12-30' }, 'right').date, '2026-12-31');
  let selected: Selection = first;
  for (const metric of ['tools', 'tokens', 'cost', 'prompts']) {
    selected = move(selected, 'tab');
    assert.equal(selected.metric, metric);
  }
});

test('summary and explorer stay within the terminal and keep the selected day visible', () => {
  const report = buildReport(demoTally(2026), { year: 2026, demo: true }).report;
  report.models[0]!.name = '超长模型名称'.repeat(20);
  const selected = { date: '2026-12-31', metric: 'tools' } as const;
  for (const [columns, height] of [
    [28, 14],
    [42, 22],
    [60, 19],
    [68, 17],
    [80, 24],
    [102, 32],
    [128, 38],
    [170, 48],
  ] as const) {
    for (const color of [false, true]) {
      const meta = { color, columns, opened: false, linkLength: 728 };
      const explorer = renderExplorer(report, meta, height, selected);
      const details = renderDetails(report, meta, height, 100);
      assert.equal(explorer.split('\r\n').length, height);
      assert.equal(details.screen.split('\r\n').length, height);
      assert.ok(explorer.includes(selected.date));
      assert.ok(explorer.includes('◆'));
      assert.ok(stripAnsi(explorer).includes('q'));
      assert.ok(details.screen.includes('语言') || details.screen.includes('TypeScript'));
      for (const output of [renderSummary(report, meta), explorer, details.screen]) {
        assert.ok(stripAnsi(output).includes('Powered by Lody'));
        assert.ok(stripAnsi(output).includes('lody.ai'));
        if (color) assert.ok(output.includes('\x1b]8;;https://lody.ai/zh/\x07'));
        if (columns >= 80) assert.ok(output.includes('一个工作区，驾驭所有 Coding Agent'));
        if (!color) assert.ok(!output.includes('\x1b'));
        assert.ok(output.split(/\r?\n/).every((line) => displayWidth(line) <= columns));
      }
    }
  }
});

test('all cut treatments keep the same width for short and supplementary Han seals', () => {
  for (const cut of ['han', 'qin', 'xi', 'yuan', 'mixed', 'round'] as const) {
    for (const seal of ['岁', '岁印', '岁印年', '𠮷星高照'])
      assert.deepEqual(renderSeal(seal, cut, createStyle(true)).map(displayWidth), [8, 8, 8, 8]);
  }
  assert.equal(displayWidth('e\u0301👩‍💻'), 3);
});
