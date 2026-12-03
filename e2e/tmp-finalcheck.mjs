import { chromium } from '@playwright/test';
const browser = await chromium.launch({
  executablePath:
    process.env.HOME +
    '/Library/Caches/ms-playwright/chromium-1243/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
});
const page = await browser.newPage({ viewport: { width: 1100, height: 760 }, deviceScaleFactor: 2 });
page.on('pageerror', (e) => console.log('PAGEERROR:', String(e).slice(0, 200)));
await page.goto('http://localhost:6006/iframe.html?viewMode=story&id=components-lodysidebar--default');
await page.locator('button[aria-label="Filter sidebar"]').first().waitFor({ state: 'visible', timeout: 20000 });
await page.waitForTimeout(600);
await page.locator('button[aria-label="Filter sidebar"]').first().click();
await page.locator('[role="menu"]').first().waitFor({ state: 'visible' });
await page.waitForTimeout(400);
await page.screenshot({ path: '/tmp/final-in-ui.png' });
// hover tasks submenu
await page.locator('[role="menu"] [role="menuitem"]').nth(1).hover();
await page.waitForTimeout(600);
await page.screenshot({ path: '/tmp/final-tasks-sub.png' });
await browser.close();
console.log('done');
