import { expect, test, type Page } from '@playwright/test';

test.use({ colorScheme: 'light', reducedMotion: 'no-preference' });

async function openLanding(page: Page, width: number) {
  await page.setViewportSize({ width, height: 900 });
  await page.goto('/iframe.html?id=chat-homedashboard--landing&viewMode=story&globals=locale:en');
  await expect(page.getByTestId('home-now')).toBeVisible();
}

for (const width of [1180, 720]) {
  test(`keeps the switch in place at ${width}px`, async ({ page }) => {
    await openLanding(page, width);
    for (const board of ['week', 'now']) {
      const label = page.locator(`[data-segment=${board}]`).first();
      const before = await label.boundingBox();
      await page.locator(`[data-segment=${board}]`).evaluate((element: HTMLElement) => element.click());
      // Switching boards never moves the switch: the board's slot keeps one height, and both
      // segments keep their summaries, so the next press lands where this one did.
      const after = await label.boundingBox();
      expect(Math.abs(after!.y - before!.y)).toBeLessThan(1);
      expect(Math.abs(after!.x - before!.x)).toBeLessThan(1);
      await expect(page.getByTestId(board === 'now' ? 'home-now' : 'home-week')).toBeVisible();
    }
    await page.getByTestId('home-dashboard-fold').click();
    await expect(page.getByTestId('home-now')).toHaveCount(0);
    await page.getByTestId('home-dashboard-fold').click();
    await expect(page.getByTestId('home-now')).toBeVisible();
  });
}

test('switching starts no view transition', async ({ page }) => {
  await openLanding(page, 1180);
  await page.evaluate(() => {
    document.startViewTransition = (() => {
      throw new Error('startViewTransition must not be called');
    }) as typeof document.startViewTransition;
  });
  await page.locator('[data-segment=week]').click();
  await expect(page.getByTestId('home-week')).toBeVisible();
  await page.locator('[data-segment=now]').click();
  await expect(page.getByTestId('home-now')).toBeVisible();
  await page.getByTestId('home-dashboard-fold').click();
  await expect(page.getByTestId('home-now')).toHaveCount(0);
  await page.getByTestId('home-dashboard-fold').click();
  await expect(page.getByTestId('home-now')).toBeVisible();
  await expect(page.locator('[data-segment=now]')).toHaveAttribute('aria-expanded', 'true');
});