import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import process from 'node:process';
import { Command } from 'commander';
import { openBrowser } from '@/utils/open-browser';
import { buildReport } from './build';
import { demoTally } from './demo';
import { explore } from './explore';
import { detectCliLang, LODY_BRAND } from './i18n';
import { HOME, linkOf } from './link';
import { helpFor, parseOptions, peekLang } from './options';
import { named } from './persona';
import type { Report } from './report';
import { scanYear } from './scan';
import { ProgressView, renderSummary } from './tui';

const openInBrowser = (url: string): void => {
  void openBrowser(url).catch(() => {});
};

async function runWrapped(argv: string[]): Promise<void> {
  const color = process.stderr.isTTY && !process.env.NO_COLOR;
  const detectedLang = peekLang(argv, detectCliLang());
  const options = parseOptions(argv, new Date(), detectedLang);
  const en = options.lang === 'en';
  if (options.help) {
    process.stdout.write(`${helpFor(options.lang)}\n`);
    return;
  }

  let report: Report;
  let scanMeta: { elapsedMs?: number; cached?: number; read?: number; sourceLabel?: string } = {};
  if (options.from) {
    report = JSON.parse(readFileSync(options.from, 'utf8')) as Report;
    if (report.schema !== 'suiyin/v3') {
      throw new Error(
        en
          ? `${options.from} is not from this version of suiyin. Re-export with --json.`
          : `${options.from} 不是这一版 suiyin 的统计数据，重新用 --json 导出一份`
      );
    }
    if (options.seal) {
      report = { ...report, persona: { ...report.persona, text: options.seal } };
    }
    if (options.cut) {
      report = { ...report, cut: named(options.cut) };
    }
    scanMeta = { sourceLabel: en ? 'from file' : '来自导出文件' };
  } else if (options.demo) {
    ({ report } = buildReport(demoTally(options.year), { ...options }));
  } else {
    const started = Date.now();
    const progress = new ProgressView(process.stderr, options.year, color, options.lang);
    try {
      const result = await scanYear({ ...options, onProgress: (event) => progress.update(event) });
      if (Object.keys(result.tally.sessions).length === 0) {
        throw new Error(
          en
            ? `No sessions found for ${options.year}. Try --demo to preview.`
            : `没有找到 ${options.year} 年的会话。可以先用 --demo 看看效果`
        );
      }
      ({ report } = buildReport(result.tally, {
        ...options,
        owner: homedir(),
        unreadable: result.unreadable,
      }));
      scanMeta = { elapsedMs: Date.now() - started, cached: result.cached, read: result.read };
    } finally {
      progress.finish();
    }
  }

  if (options.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }

  // Another copy of the site can be tried out with SUIYIN_SITE.
  const site = process.env.SUIYIN_SITE ?? HOME;
  const link = linkOf(report, site);
  const hashIndex = link.indexOf('#');
  const openUrl = `${link.slice(0, hashIndex)}${en ? '?lang=en' : ''}${link.slice(hashIndex)}.me`;
  const meta = {
    color,
    lang: options.lang,
    columns: process.stderr.columns ?? 80,
    linkLength: link.length - site.length - 1,
    opened: options.open,
    ...scanMeta,
  };
  if (meta.opened) {
    openInBrowser(openUrl);
  }
  if (options.tui && process.stdin.isTTY && process.stderr.isTTY && process.env.TERM !== 'dumb') {
    if (!(await explore(report, meta, () => openInBrowser(LODY_BRAND[options.lang].url)))) {
      process.exitCode = 130;
      return;
    }
  } else {
    process.stderr.write(renderSummary(report, meta));
  }
  process.stdout.write(`${link}\n`);
}

export const wrappedCommand = new Command('wrapped')
  .description('Carve your year with coding agents into a seal and open it in the browser')
  .usage('[options]')
  .helpOption(false)
  .allowUnknownOption()
  .allowExcessArguments()
  .action(async () => {
    try {
      await runWrapped(wrappedCommand.args);
    } catch (error) {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    }
  });

wrappedCommand.helpInformation = () => `${helpFor(detectCliLang())}\n`;
