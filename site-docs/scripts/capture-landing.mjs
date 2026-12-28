#!/usr/bin/env node
// Developer-only. Use a local product Storybook (optionally --notes) or
// --ios <folder> with native captures, never during a site build.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, devices } from 'playwright-core';

const args = process.argv.slice(2);
const [source, option] = args.filter((arg) => arg !== '--light');
const theme = args.includes('--light') ? 'light' : 'dark';
const variant = theme === 'light' ? '-light' : '';
const languages = [
  ['en', 'en', 'en-US', 'Autosave drafts', 'Maya Chen', 'Mergeable'],
  ['zh', 'zh_CN', 'zh-CN', '草稿自动保存', '陈夏', '可合并'],
  ['zh-hant', 'zh_Hant', 'zh-TW', '草稿自動儲存', '陳夏', '可合併'],
];
const desktop = { width: 1260, height: 844 };
const detail = { width: 390, height: 916 };
const note = { width: 466, height: 250 };

function encode(input, name, options = ['-lossless', '-z', '7']) {
  const path = fileURLToPath(new URL(`../public/landing/${name}.webp`, import.meta.url));
  execFileSync('cwebp', ['-quiet', ...options, '-o', path, '--', '-'], { input });
  console.log(name);
}

// Generate both density choices from the original simulator PNG, not from
// the fallback WebP. This offline step runs alongside the iOS simulator.
function encodePhone(input, suffix) {
  const temp = mkdtempSync(join(tmpdir(), 'lody-phone-'));
  try {
    for (const [prefix, width] of [
      ['phone-sm', 688],
      ['phone', 804],
    ]) {
      const output = fileURLToPath(
        new URL(`../public/landing/${prefix}-${suffix}.avif`, import.meta.url)
      );
      const resized = join(temp, 'phone.png');
      execFileSync('sips', ['--resampleWidth', String(width), input, '--out', resized]);
      execFileSync('avifenc', ['-s', '6', '-q', '65', '-y', '444', resized, output]);
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

// Native captures are independent of Storybook. Never substitute a web viewport
// for either iPhone display, even on a machine without Xcode.
if (source === '--ios') {
  const folder = option;
  if (!folder) throw new Error('Expected --ios <directory of native PNGs>');
  for (const [suffix] of languages) {
    for (const [screen, width] of [
      ['phone', 804],
      ['handset', 402],
    ]) {
      const name = `${screen}-${suffix}${variant}`;
      const path = join(folder, name + '.png');
      const png = readFileSync(path);
      if (png.readUInt32BE(16) !== 1206 || png.readUInt32BE(20) !== 2622) {
        throw new Error(`${name} must be a full iPhone 17 Pro capture`);
      }
      if (screen === 'phone') encodePhone(path, suffix + variant);
      encode(png, name, ['-q', '93', '-m', '6', '-sharp_yuv', '-resize', String(width), '0']);
    }
  }
  process.exit(0);
}

async function save(page, name, clip) {
  encode(await page.screenshot({ clip, animations: 'disabled' }), name);
}

const storybook = new URL(source ?? 'http://127.0.0.1:6006');
const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL ?? 'chromium' });
try {
  for (const [suffix, language, locale, title, reviewer, ready] of languages) {
    for (const [view, scale] of [
      ['workspace', 1],
      ['workspace', 2],
      ['review', 2],
      ['today', 2],
    ]) {
      const mobile = view === 'review';
      const notes = view === 'today';
      if (option === '--notes' && !notes) continue;
      const page = await browser.newPage({
        ...(mobile ? devices['iPhone 13'] : {}),
        viewport: notes ? note : mobile ? detail : desktop,
        deviceScaleFactor: scale,
        locale,
        timezoneId: 'Asia/Shanghai',
        colorScheme: theme,
        reducedMotion: 'reduce',
      });
      // Keep fictional repositories offline. The sidebar falls back to the GitHub mark.
      await page.route(/^https?:/, (route) =>
        new URL(route.request().url()).origin === storybook.origin
          ? route.continue()
          : route.abort()
      );
      await page.clock.setFixedTime(new Date('2026-12-08T02:25:30Z'));
      const url = new URL('/iframe.html', storybook);
      url.search = new URLSearchParams({
        viewMode: 'story',
        id: notes ? 'today-with-conversations--landing' : 'site-workspace--conversation',
        globals: `theme:${theme};locale:${language}`,
      });
      await page.goto(url.href, { waitUntil: 'commit' });
      const author = page.getByText(reviewer, { exact: true }).first();
      const results = page.locator('table').filter({ hasText: '842' }).first();
      if (notes) {
        await page.getByText('842', { exact: false }).first().waitFor({ timeout: 150000 });
      } else {
        await page.getByText(title, { exact: true }).first().waitFor({ timeout: 150000 });
        await author.waitFor();
        if (!mobile) await page.getByText(ready, { exact: true }).waitFor();
        await results.waitFor();
      }
      await page.waitForLoadState('networkidle');
      await page.evaluate(async () => {
        await document.fonts.ready;
        await Promise.all([...document.images].map((img) => img.decode().catch(() => {})));
        await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
      });
      if ((await page.locator('html.dark').count()) !== Number(theme === 'dark'))
        throw new Error(`${view} did not render the ${theme} theme`);
      const copy = await page.locator('body').innerText();
      // File extensions and the model name belong to the product. Message is
      // the editor's visually hidden accessibility label in the story.
      const unexpected =
        suffix === 'en'
          ? copy.match(/\p{Script=Han}+/gu)
          : copy.replace(/\.tsx?\b|GPT-5\.5|^Message$/gm, '').match(/[a-z]+/gi);
      if (unexpected) throw new Error(`${view}-${suffix} contains unexpected copy: ${unexpected}`);
      if (!mobile) {
        const scaleSuffix = view === 'workspace' && scale === 2 ? '@2x' : '';
        await save(page, `${view}-${suffix}${variant}${scaleSuffix}`);
      } else {
        // Use the actual file list and follow-up at phone width for the handoff detail.
        const table = await results.boundingBox();
        const byline = await author.boundingBox();
        await save(page, 'review-' + suffix + variant, {
          x: 4,
          y: Math.round(table.y + table.height) + 10,
          width: 370,
          height: 164,
        });
        await save(page, 'reply-' + suffix + variant, {
          x: 27,
          y: Math.round(byline.y) - 12,
          width: 352,
          height: 116,
        });
      }
      await page.close();
    }
  }
} finally {
  await browser.close();
}
