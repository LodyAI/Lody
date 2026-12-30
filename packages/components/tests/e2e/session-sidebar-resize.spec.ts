import { expect, test } from '@playwright/test';

test('the conversation scrollbar edge stays outside the sidebar drag target', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(
    '/iframe.html?id=sessions-desktopsessiondetaillayout--open-pr-from-empty&viewMode=story'
  );
  const chat = page.locator('[data-panel-id="chat"]');
  const handle = page.locator('[data-slot="resizable-handle"]');
  await expect(handle).toBeVisible();
  const { x, y, width, height } = (await chat.boundingBox())!;
  const seam = x + width;
  const middle = y + height / 2;

  // Sample both sides of the native scrollbar and the centre of its thumb.
  for (const offset of [-11, -6, -1]) {
    await page.mouse.move(seam + offset, middle);
    await expect(handle).toHaveAttribute('data-resize-handle-state', 'inactive');
  }

  for (const offset of [1, 6, 12]) {
    await page.mouse.move(seam + offset, middle);
    await expect(handle).toHaveAttribute('data-resize-handle-state', 'hover');
  }
  await page.mouse.down();
  try {
    await page.mouse.move(seam + 12 - 80, middle);
    await expect.poll(async () => (await chat.boundingBox())!.width).toBeLessThan(width - 60);
  } finally {
    await page.mouse.up();
  }
});
