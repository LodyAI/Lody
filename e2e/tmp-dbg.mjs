import { chromium } from '@playwright/test';
const browser = await chromium.launch({
  executablePath:
    process.env.HOME +
    '/Library/Caches/ms-playwright/chromium-1243/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
});
const page = await browser.newPage({ viewport: { width: 1100, height: 760 } });
page.on('pageerror', (e) => console.log('PAGEERROR:', String(e).slice(0, 300)));
page.on('console', (m) => { if (m.type() === 'error') console.log('CONSOLE:', m.text().slice(0, 300)); });
await page.goto('http://localhost:6006/iframe.html?viewMode=story&id=components-lodysidebar--default', { waitUntil: 'load', timeout: 30000 });
await page.waitForTimeout(5000);
await page.screenshot({ path: '/tmp/dbg-story.png' });
const btns = await page.locator('button[aria-label]').count();
console.log('buttons with aria-label:', btns);
await browser.close();
