import assert from 'node:assert/strict';
import { test } from 'vitest';
import { buildReport } from './build';
import { demoTally } from './demo';
import {
  colophonEn,
  cutLabel,
  cutReasonText,
  detectCliLang,
  fmtDay,
  fmtHour,
  fmtSpoken,
  ganzhiPinyin,
  LEGEND_INFO,
  legendInfo,
  personaReasonText,
  resolveLang,
  toolLabel,
  VERSES,
  weekdayNames,
  weekdaySingle,
} from './i18n';
import { cutIds, legendTexts, toolNames, traits } from './names';
import { helpFor, parseOptions, peekLang } from './options';
import { cuts, named, reasons } from './persona';
import type { Cut } from './report';
import { renderDetails, renderExplorer, renderSummary, stripAnsi } from './tui';

test('resolveLang and detectCliLang handle POSIX neutral locales and fallbacks', () => {
  assert.equal(resolveLang('zh-CN'), 'zh');
  assert.equal(resolveLang('zh_Hans'), 'zh');
  assert.equal(resolveLang('en-US'), 'en');
  assert.equal(resolveLang('fr-FR'), undefined);
  assert.equal(detectCliLang({ LC_ALL: 'zh_CN.UTF-8', LANG: 'en_US.UTF-8' }, 'en-US'), 'zh');
  assert.equal(detectCliLang({ LC_ALL: 'C.UTF-8', LANG: 'C.UTF-8' }, 'en-US'), 'en');
  assert.equal(detectCliLang({ LC_ALL: '', LANG: 'POSIX' }, 'zh-CN'), 'zh');
  assert.equal(detectCliLang({ LANG: 'en_GB.UTF-8' }, 'zh-CN'), 'en');
  assert.equal(detectCliLang({}, 'ja-JP'), 'zh');
});

test('shared formatters match zh and en conventions', () => {
  assert.equal(fmtSpoken(1_250_000, 'en'), '1.3M');
  assert.equal(fmtSpoken(42_500, 'en'), '43K');
  assert.equal(fmtSpoken(1_250_000, 'zh'), '125 万');
  assert.equal(fmtDay('2026-03-07', 'en'), 'Mar 7');
  assert.equal(fmtDay('2026-03-07', 'zh'), '3 月 7 日');
  assert.equal(fmtHour(0, 'en'), '12 AM');
  assert.equal(fmtHour(15, 'en'), '3 PM');
  assert.equal(fmtHour(15, 'zh'), '下午 3 点');
  assert.equal(weekdayNames('en')[0], 'Mon');
  assert.equal(weekdaySingle('en').length, 7);
  assert.equal(toolLabel('终端', 'en'), 'Terminal');
  assert.equal(toolLabel('终端', 'zh'), '终端');
  for (const name of toolNames.list)
    assert.ok(!/[\u4e00-\u9fff]/.test(toolLabel(name, 'en')), `tool ${name} missing English label`);
});

test('personaReasonText and cutReasonText translate every id while keeping traditional cut names', () => {
  for (const id of traits.list) {
    const zh = reasons[id as keyof typeof reasons](42, 'continue');
    const en = personaReasonText({ id, text: '知行合一', value: 42, reason: zh }, 'en');
    assert.ok((en.length > 0 && en !== zh) || (id === 'balanced' && en.length > 0));
    assert.ok(!/[\u4e00-\u9fff]/.test(en), `trait ${id} English reason still has Han: ${en}`);
  }
  for (const id of cutIds.list as Cut['id'][]) {
    const cut: Cut = { id, name: cuts[id], value: 12, asked: false, reason: '中文理由' };
    const label = cutLabel(cut, 'en');
    assert.ok(label.startsWith(cuts[id]), `cut ${id} should keep Chinese name`);
    assert.ok(label.includes('('), `cut ${id} should include English gloss`);
    const reason = cutReasonText(cut, 'en');
    assert.ok(!/[\u4e00-\u9fff]/.test(reason), `cut ${id} English reason still has Han: ${reason}`);
  }
  assert.equal(cutReasonText(named('元朱文'), 'en'), 'A carving style you chose yourself');
});

test('parseOptions supports --lang and localized error messages', () => {
  assert.equal(peekLang(['--lang', 'en'], 'zh'), 'en');
  assert.equal(peekLang(['--lang=zh-CN'], 'en'), 'zh');
  assert.equal(parseOptions(['--lang', 'en']).lang, 'en');
  assert.equal(parseOptions([], new Date(2026, 11, 29), 'en').lang, 'en');
  assert.throws(() => parseOptions(['--lang', 'jp']), /zh/);
  assert.throws(() => parseOptions(['--lang', 'en', '--seal', 'abc']), /Chinese characters/);
  assert.throws(() => parseOptions(['--lang', 'en', '--cut', 'laser']), /--cut expects/);
  assert.throws(
    () => parseOptions(['--lang', 'en', '--timezone', 'Mars/Base']),
    /Unknown time zone/
  );
  assert.match(helpFor('en'), /carve your year with coding agents into a seal/);
  assert.match(helpFor('en'), /元朱文/);
});

test('English TUI keeps seal and side inscription in Chinese while translating chrome', () => {
  const { report } = buildReport(demoTally(2026), { year: 2026 });
  const meta = {
    color: false,
    lang: 'en' as const,
    columns: 100,
    linkLength: 728,
    opened: false,
    cached: 10,
    read: 2,
    elapsedMs: 320,
  };
  const summary = stripAnsi(renderSummary(report, meta));
  assert.match(summary, /2026 Wrapped/);
  assert.match(summary, /Sessions/);
  assert.match(summary, /Prompts/);
  assert.match(summary, /Sealed\. Copy the link/);
  assert.ok(summary.includes(report.persona.text), 'seal text should stay Chinese');
  assert.ok(summary.includes(report.colophon.text), 'colophon should stay Chinese');
  assert.ok(summary.includes(report.cut.name), 'cut name should stay Chinese');

  const explorer = stripAnsi(
    renderExplorer(report, meta, 34, { date: '2026-07-01', metric: 'prompts' })
  );
  assert.match(explorer, /Activity/);
  assert.match(explorer, /details/);
  assert.match(explorer, /Open lody\.ai/);

  const details = stripAnsi(renderDetails(report, meta, 34, 0).screen);
  assert.match(details, /Tool calls/);
  assert.match(details, /Terminal/);
  assert.ok(details.includes(report.persona.text));
  assert.match(details, /In 2026 \(Year of Bingwu\)/);
});

test('colophon, classical verses, and all 56 seal legends carry English translations', () => {
  assert.equal(ganzhiPinyin(2026), 'Bingwu');
  assert.equal(colophonEn(2026, 5662), 'In 2026 (Year of Bingwu), 5,662 prompts were spoken.');
  assert.equal(colophonEn(2026, 1), 'In 2026 (Year of Bingwu), 1 prompt was spoken.');
  assert.ok(VERSES.length >= 10);
  for (const v of VERSES) {
    assert.ok(/[\u4e00-\u9fff]/.test(v.zh));
    assert.ok(v.en.length > 0 && !/[\u4e00-\u9fff]/.test(v.en));
  }
  assert.equal(Object.keys(LEGEND_INFO).length, legendTexts.list.length);
  for (const legend of legendTexts.list) {
    const info = legendInfo(legend);
    assert.ok(info, `missing LEGEND_INFO for ${legend}`);
    assert.ok(info.pinyin.length > 0 && !/[\u4e00-\u9fff]/.test(info.pinyin));
    assert.ok(info.meaning.length > 0 && !/[\u4e00-\u9fff]/.test(info.meaning));
  }
});
