// Developer-only. Render product stories with sample data, not a live workspace.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { LANDING_COPY } from '../components/landing-copy.ts';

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
const annotationLanguages = [
  ...languages,
  ['ja', 'ja', 'ja-JP'],
  ['ko', 'ko', 'ko-KR'],
  ['es', 'es', 'es-ES'],
  ['fr', 'fr', 'fr-FR'],
  ['ru', 'ru', 'ru-RU'],
];
// Keep the controls at desktop size, framing just the relevant panel.
const scenes = [
  ['machines', 'site-workflows--machines', 600, 520],
  ['annotation', 'sessions-browser-preview-states--annotate-chart', 486, 304],
  ['inbox', 'sidebar-status-view--default', 760, 820],
  ['genui', 'ai-gui-genui-surface--interactive', 350, 200],
  ['automation', 'sessions-sessionautodelivery--automation-menu-on', 430, 540],
  ['mobile', 'sessions-ios-simulator-panel--previewing-local', 460, 728],
  ['schedule', 'workspace-schedules--list', 500, 305],
  ['mcp', 'settings-mcpofficialcatalog--gallery', 616, 442],
  ['repositories', 'sessions-sessionprojectmemberschip--mixed', 520, 388],
  ['switching', 'sessions-sessionforkdestinationmenu--available', 370, 350],
  ['usage', 'settings-usagecalendarvisualization--default', 704, 480],
];

// Several stories ship English-only examples, independent of the Storybook locale.
const examples = {
  inbox: [
    [
      'Refactor sidebar Status view',
      '测试 Windows 上的草稿恢复',
      '測試 Windows 上的草稿復原',
      'Test draft recovery on Windows',
    ],
    [
      'Approve prod DB migration plan',
      '批准在 Mac 上运行测试',
      '核准在 Mac 上執行測試',
      'Approve tests on Mac',
    ],
    [
      'Fix OAuth refresh race condition',
      '检查 Linux 上的保存耗时',
      '檢查 Linux 上的儲存耗時',
      'Check save time on Linux',
    ],
  ],
  genui: [
    ['Progress', '自动保存间隔（秒）', '自動儲存間隔（秒）', 'Autosave interval (seconds)'],
    ['On', '已开启', '已開啟'],
    ['Reset', '重置', '重設'],
  ],
  schedule: [
    ['Check dependencies for advisories', '检查依赖更新', '檢查相依套件更新'],
    ['Post the standup summary', '发送晨会摘要', '傳送晨會摘要'],
    ['Review the latest changes', '审查最新提交', '審查最新提交'],
  ],
  repositories: [['Shop', '商城', '商城']],
};

async function prepare(page, name, language, variant) {
  if (name === 'annotation') {
    // Select the chart through the live inspector. The draft stays unsent.
    const preview = page.frameLocator('[data-lody-managed-preview-frame]');
    await preview.locator('[data-lody-visual-annotation-interaction-layer]').waitFor();
    const chart = await preview.locator('#active-users').boundingBox();
    await page.mouse.click(chart.x + chart.width / 2, chart.y + chart.height / 2);
    const draft = page.locator('[data-lody-visual-comment-draft]');
    const [locale] = annotationLanguages[language];
    await draft.locator('textarea').fill(LANDING_COPY[locale].team.annotation);
    await draft.getByText('figure#active-users', { exact: true }).waitFor();
  }
  if (name === 'genui') {
    const slider = page.getByRole('slider');
    await slider.press('Home');
    for (let i = 0; i < 5; i++) await slider.press('ArrowRight');
    await slider.blur();
    await page.getByText('5', { exact: true }).waitFor();
  }
  if (name === 'mobile') {
    const phone = readFileSync(
      new URL('../phone-' + languages[language][0] + variant + '.webp', out)
    );
    // The simulator story has a blank test stream. Supply the site's native iOS capture.
    const viewer = page.frameLocator('iframe').locator('body');
    await viewer.getByText('9:41').waitFor();
    await viewer.evaluate(async (body, data) => {
      const img = new Image();
      img.src = 'data:image/webp;base64,' + data;
      img.style.width = '100%';
      body.replaceChildren(img);
      await img.decode();
    }, phone.toString('base64'));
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

// Focus on the three delivery actions. The rows above wrap differently by locale.
async function deliveryClip(page) {
  const title = await page.getByText(/^(Auto delivery|自动交付|自動交付)$/).boundingBox();
  const last = await page.getByText('Rebase', { exact: true }).boundingBox();
  return {
    x: 45,
    y: Math.floor(title.y) - 11,
    width: 340,
    height: Math.round(last.y + last.height - title.y) + 24,
  };
}

const browser = await chromium.launch({
  channel: process.env.BROWSER_CHANNEL ?? 'chromium',
  args: ['--force-device-scale-factor=2'],
});
try {
  for (const [index, [suffix, language, locale]] of annotationLanguages.entries()) {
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
      if (name !== 'annotation' && index >= languages.length) continue;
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
          inbox: { x: 0, y: 300, width: 300, height: 190 },
          genui: { x: 0, y: 8, width: 350, height: 158 },
          automation: name === 'automation' ? await deliveryClip(page) : undefined,
          switching: { x: 92, y: 54, width: 256, height: 172 },
          repositories: { x: 40, y: 61, width: 440, height: 276 },
          mcp: name === 'mcp' ? await catalogClip(page) : undefined,
          usage: { x: 24, y: 24, width: 656, height: 342 },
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
