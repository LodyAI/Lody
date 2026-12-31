import assert from 'node:assert/strict';
import { test } from 'vitest';
import { buildReport } from './build';
import { inscription } from './colophon';
import { hanNumber, watchAt, watches, yearName } from './han';
import { demoTally } from './demo';

test('numbers are written the way they are said', () => {
  const said = {
    0: '零',
    7: '七',
    10: '十',
    16: '十六',
    20: '二十',
    101: '一百零一',
    110: '一百一十',
    1005: '一千零五',
    1050: '一千零五十',
    6146: '六千一百四十六',
    10000: '一万',
    10010: '一万零一十',
    20300: '二万零三百',
    100000: '十万',
    215241: '二十一万五千二百四十一',
    1000001: '一百万零一',
  };
  for (const [value, text] of Object.entries(said)) assert.equal(hanNumber(Number(value)), text);
});

test('years carry their stem and branch', () => {
  assert.deepEqual([1984, 2024, 2025, 2026, 2043].map(yearName), [
    '甲子',
    '甲辰',
    '乙巳',
    '丙午',
    '癸亥',
  ]);
});

test('the report carries its first side inscription', () => {
  const { report } = buildReport(demoTally(2026), { year: 2026, demo: true });
  assert.equal(report.colophon.text, `丙午年说了${hanNumber(report.totals.prompts)}句话`);
});

test('hours fold into the twelve watches, the first of which straddles midnight', () => {
  const hours = Array.from({ length: 24 }, (_, hour) => hour);
  assert.deepEqual(watches(hours), [23, 3, 7, 11, 15, 19, 23, 27, 31, 35, 39, 43]);
  assert.equal(watchAt(16 * 60), '申');
  assert.equal(watchAt(23 * 60 + 5), '子');
  assert.equal(watchAt(30), '子');
  assert.equal(watchAt(5 * 60 + 59), '卯');
});
