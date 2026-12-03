import { chromium } from '@playwright/test';
const browser = await chromium.launch({
  executablePath:
    process.env.HOME +
    '/Library/Caches/ms-playwright/chromium-1243/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
});
const page = await browser.newPage({ viewport: { width: 1100, height: 760 } });
await page.goto('http://localhost:6006/iframe.html?viewMode=story&id=components-lodysidebar--default', { waitUntil: 'load', timeout: 30000 });
await page.waitForTimeout(4000);
const labels = await page.evaluate(() =>
  [...document.querySelectorAll('button[aria-label]')].map((b) => b.getAttribute('aria-label')).slice(0, 50)
);
console.log(JSON.stringify(labels, null, 1));
await browser.close();
