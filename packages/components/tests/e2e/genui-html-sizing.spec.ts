import { expect, test, type Page } from '@playwright/test';

const frame = (page: Page, title: string) => page.locator(`iframe[title="${title}"]`);

/** Card height once a further round of frame resizes and measurements changes nothing. */
async function settledHeight(page: Page, title: string) {
  return frame(page, title).evaluate(async (iframe) => {
    const host = iframe.parentElement!;
    const nextFrame = () => new Promise(requestAnimationFrame);
    let previous = -1;
    for (let round = 0; round < 10 && host.offsetHeight !== previous; round += 1) {
      previous = host.offsetHeight;
      // Enough frames for the widget to measure, post, and have the host apply the height.
      for (let i = 0; i < 6; i += 1) await nextFrame();
      await Promise.all(host.getAnimations().map((animation) => animation.finished));
    }
    return host.offsetHeight === previous ? previous : Number.NaN;
  });
}

// The host sizes the card from the widget, so a widget that sizes itself from the card
// would otherwise push it to the maximum height and keep it there.
test('an inline HTML card fits its content and never grows from its own height', async ({
  page,
}) => {
  // Browsers pause animation frames in off-screen frames, so keep every card on screen.
  await page.setViewportSize({ width: 1000, height: 4000 });
  await page.goto('/iframe.html?id=ai-gui-genui-surface--html-sizing&viewMode=story');
  await expect(page.locator('iframe[data-lody-genui-html-frame]')).toHaveCount(7, {
    timeout: 20_000,
  });
  await expect(page.frameLocator('iframe[title="Collapsible"]').getByRole('button')).toBeVisible();

  await expect.poll(() => settledHeight(page, 'Short')).toBe(150);
  await expect.poll(() => settledHeight(page, 'Full height stage')).toBe(320);
  await expect.poll(() => settledHeight(page, 'Padded page')).toBe(312);
  await expect.poll(() => settledHeight(page, 'Percentage height')).toBe(320);
  expect(await settledHeight(page, 'Fixed canvas')).toBe(280);
  // An inline canvas leaves a few pixels for the text baseline below it.
  const canvas = await settledHeight(page, 'Window canvas');
  expect(canvas).toBeGreaterThanOrEqual(280);
  expect(canvas).toBeLessThan(295);

  const open = await settledHeight(page, 'Collapsible');
  expect(open).toBeGreaterThan(500);
  await page.frameLocator('iframe[title="Collapsible"]').getByRole('button').click();
  await expect.poll(() => settledHeight(page, 'Collapsible')).toBe(120);
});
