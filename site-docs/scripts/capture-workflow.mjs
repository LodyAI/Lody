// Developer-only. Render product stories with sample data, not a live workspace.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const origin = new URL(process.argv[2] ?? 'http://127.0.0.1:6006');
const requested = process.argv.slice(3).filter((arg) => arg !== '--light');
const themes = process.argv.includes('--light') ? ['light'] : ['dark', 'light'];
const out = new URL('../public/landing/workflow/', import.meta.url);
mkdirSync(out, { recursive: true });
const languages = [
  ['en', 'en', 'en-US'],
  ['zh', 'zh_CN', 'zh-CN'],
  ['zh-hant', 'zh_Hant', 'zh-TW'],
];
// Keep the controls at desktop size, framing just the relevant panel.
const scenes = [
  ['machines', 'site-workflows--machines', 600, 520],
  ['genui', 'site-feature-previews--genui', 768, 584],
  ['automation', 'site-feature-previews--automation', 768, 598],
  ['preview', 'sessions-browser-preview-states--annotate-chart', 486, 304],
  ['mobile', 'site-feature-previews--mobile', 912, 584],
  ['schedule', 'workspace-schedules--list', 500, 305],
  ['mcp', 'settings-mcpofficialcatalog--gallery', 616, 442],
  ['repositories', 'sessions-sessionprojectmemberschip--repositories', 520, 388],
  ['switching', 'sessions-sessionforkdestinationmenu--available', 370, 350],
  ['usage', 'settings-statssettings--long-range', 720, 820],
];

// Several stories ship English-only examples, independent of the Storybook locale.
const examples = {
  schedule: [
    ['Check dependencies for advisories', '检查依赖更新', '檢查相依套件更新'],
    ['Post the standup summary', '发送晨会摘要', '傳送晨會摘要'],
    ['Review the latest changes', '审查最新提交', '審查最新提交'],
  ],
};

async function prepare(page, name, language, variant) {
  if (name === 'preview') {
    const frame = page.frameLocator('[data-lody-managed-preview-frame]');
    await frame.locator('[data-lody-visual-annotation-interaction-layer]').waitFor();
    const chart = await frame.locator('#active-users').boundingBox();
    await page.mouse.click(chart.x + chart.width / 2, chart.y + chart.height / 2);
    const draft = page.locator('[data-lody-visual-comment-draft]');
    await draft
      .locator('textarea')
      .fill(
        [
          'Show last week as a dashed line for comparison',
          '用虚线标出上周同期的数据',
          '用虛線標出上週同期的數據',
        ][language]
      );
    await draft.getByText('figure#active-users', { exact: true }).waitFor();
  }
  if (name === 'genui') await page.getByRole('slider').waitFor();
  if (name === 'automation') await page.getByRole('table').waitFor();
  if (name === 'mobile') {
    const phone = readFileSync(
      new URL('../handset-' + languages[language][0] + variant + '.webp', out)
    );
    // The narrow hero reserves a gap for the live water controls. Use the full chat here.
    const viewer = page.frameLocator('iframe').locator('body');
    await viewer.getByText('9:41').waitFor();
    await viewer.evaluate(async (body, data) => {
      const img = new Image();
      img.src = 'data:image/webp;base64,' + data;
      img.style.width = '100%';
      body.replaceChildren(img);
      await img.decode();
    }, phone.toString('base64'));
    // Frame the simulator's clipping viewport without resizing the native screen.
    await page.addStyleTag({
      content: `
        [data-testid="ios-simulator-device"] > div:has(iframe) {
          border-radius: 34px !important;
          box-shadow: 0 0 0 5px #090a0c, 0 0 0 6px #a1a7af,
                      0 0 0 7px #454950, 0 4px 12px 5px #0004;
        }
        [data-testid="ios-simulator-device"] > div:has(iframe)::after {
          content: '';
          position: absolute;
          inset: 9px 36% auto;
          height: 17px;
          border-radius: 12px;
          background: black;
        }
      `,
    });
  }
  if (name === 'repositories') await page.getByText('acme/api').first().waitFor();
  if (name === 'switching')
    await page
      .getByText(/worktree/i)
      .first()
      .waitFor();
  if (examples[name]) {
    const labels = examples[name].map(([source, zh, traditional, en = source]) => [
      source,
      [en, zh, traditional][language],
    ]);
    await page.evaluate((entries) => {
      const labels = new Map(entries);
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const replacement = labels.get(node.textContent.trim());
        if (replacement) node.textContent = replacement;
      }
    }, labels);
  }
}

// Show the two complete rows around the integrations mentioned in the copy.
// Their height depends on the translation of the service descriptions.
async function catalogClip(page) {
  const range = page.getByText('Linear', { exact: true }).first();
  const last = page.getByText('Playwright', { exact: true }).first();
  const [top, bottom] = await Promise.all([range.boundingBox(), last.boundingBox()]);
  return { x: 24, y: Math.floor(top.y) - 14, width: 568, height: Math.round(bottom.y - top.y) };
}

const browser = await chromium.launch({
  channel: process.env.BROWSER_CHANNEL ?? 'chromium',
  args: ['--force-device-scale-factor=2'],
});
try {
  for (const [index, [suffix, language, locale]] of languages.entries()) {
    const context = await browser.newContext({
      locale,
      deviceScaleFactor: 2,
      colorScheme: 'dark',
      reducedMotion: 'reduce',
      timezoneId: 'Asia/Shanghai',
    });
    const page = await context.newPage();
    await page.clock.setFixedTime(new Date('2026-12-08T02:25:30Z'));
    for (const [name, id, width, height] of scenes) {
      if (requested.length && !requested.includes(name)) continue;
      for (const theme of themes) {
        console.log(suffix, name, theme);
        await page.emulateMedia({ colorScheme: theme });
        await page.mouse.move(0, 0);
        await page.setViewportSize({ width, height });
        const url = new URL('/iframe.html', origin);
        url.search = new URLSearchParams({
          viewMode: 'story',
          id,
          globals: 'theme:' + theme + ';locale:' + language,
        });
        await page.goto(url.href, { waitUntil: 'commit' });
        await page.waitForSelector('#storybook-root > *, .sb-show-errordisplay', {
          state: 'attached',
          timeout: 150000,
        });
        if (await page.locator('.sb-show-errordisplay').count())
          throw new Error(await page.locator('body').innerText());
        await page.waitForLoadState('networkidle');
        if ((await page.locator('html.dark').count()) !== Number(theme === 'dark'))
          throw new Error(`${name} did not render the ${theme} theme`);
        const variant = theme === 'light' ? '-light' : '';
        await prepare(page, name, index, variant);
        await page.evaluate(() => document.fonts.ready);
        const panel = {
          machines: page.getByRole('menu'),
        }[name];
        if (panel) await panel.waitFor();
        const clip = {
          switching: { x: 92, y: 54, width: 256, height: 172 },
          repositories: { x: 40, y: 61, width: 440, height: 276 },
          mcp: name === 'mcp' ? await catalogClip(page) : undefined,
          usage: { x: 0, y: 0, width: 720, height: 464 },
        }[name] ?? { x: 0, y: 0, width, height };
        const input = panel
          ? await panel.screenshot({
              animations: 'disabled',
              // Leave the live menu's controls intact. The landing page supplies the glass.
              omitBackground: true,
              style: `html, body, [role="menu"] { background: transparent !important; box-shadow: none !important; }
                      #storybook-root { visibility: hidden !important; }
                      [role="menu"] { visibility: visible !important; }`,
            })
          : await page.screenshot({ clip, animations: 'disabled' });
        const dest = fileURLToPath(new URL(name + '-' + suffix + variant + '.webp', out));
        execFileSync(
          'cwebp',
          [
            '-quiet',
            ...(name === 'mobile' ? ['-q', '94', '-sharp_yuv'] : ['-lossless', '-z', '6']),
            '-o',
            dest,
            '--',
            '-',
          ],
          { input }
        );
      }
    }
    await context.close();
  }
} finally {
  await browser.close();
}
