import { chromium } from '@playwright/test';
const browser = await chromium.launch({
  executablePath:
    process.env.HOME +
    '/Library/Caches/ms-playwright/chromium-1243/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
});
const page = await browser.newPage({ viewport: { width: 900, height: 760 }, deviceScaleFactor: 2 });
page.on('console', (m) => { if (m.type() === 'error') console.log('PAGE ERROR:', m.text().slice(0, 200)); });
page.on('pageerror', (e) => console.log('PAGEERROR:', String(e).slice(0, 300)));
await page.goto('http://localhost:6006/iframe.html?viewMode=story&id=sidebar-sidebarfiltermenu--owner-list-large-team');
await page.locator('button[aria-label="Filter sidebar"]').waitFor({ state: 'visible', timeout: 15000 });
await page.waitForTimeout(800);
// story opens menu by default (defaultOpen)
const menu = page.locator('[role="menu"]').first();
const menuVisible = await menu.isVisible().catch(() => false);
console.log('menu visible:', menuVisible);
// open the Tasks submenu
await page.locator('[role="menu"] [role="menuitem"]').nth(1).hover();
await page.waitForTimeout(600);
const submenus = await page.locator('[role="menu"]').count();
console.log('menu count after hover:', submenus);
await page.screenshot({ path: '/tmp/owner-submenu.png' });
// check a member row exists in submenu
const ownerRows = await page.locator('[data-sidebar-filter-owner-row]').count();
console.log('owner rows in submenu:', ownerRows);
// click first member row (you) -> should stay open (closeOnClick false)
if (ownerRows > 0) {
  await page.locator('[data-sidebar-filter-owner-row]').first().click();
  await page.waitForTimeout(400);
  const still = await page.locator('[role="menu"]').count();
  console.log('menus still open after member click:', still);
  await page.screenshot({ path: '/tmp/owner-submenu-clicked.png' });
}
await browser.close();
