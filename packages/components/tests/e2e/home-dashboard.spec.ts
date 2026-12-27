import { expect, test, type Page } from '@playwright/test';

test.use({ colorScheme: 'light', reducedMotion: 'no-preference' });

declare global {
  interface Window {
    __vtCalls?: number;
  }
}

async function openLanding(page: Page, width: number) {
  await page.setViewportSize({ width, height: 900 });
  await page.goto('/iframe.html?id=chat-homedashboard--landing&viewMode=story&globals=locale:en');
  await expect(page.getByTestId('home-now')).toBeVisible();
  await page.evaluate(() => {
    const orig = document.startViewTransition;
    window.__vtCalls = 0;
    if (orig) {
      document.startViewTransition = (...args) => {
        window.__vtCalls = (window.__vtCalls ?? 0) + 1;
        return orig.apply(document, args);
      };
    }
  });
}

async function waitForBoardAnimations(page: Page) {
  await page.evaluate(async () => {
    const dashboard = document.querySelector('[data-testid="home-dashboard"]');
    if (!dashboard) return;
    const animations = dashboard
      .getAnimations({ subtree: true })
      .filter((animation) => animation.effect?.getTiming().iterations !== Infinity);
    await Promise.allSettled(animations.map((animation) => animation.finished));
  });
}

for (const width of [1180, 720]) {
  test(`keeps heading, line, hover, and labels stable across switches and folds at ${width}px`, async ({
    page,
  }) => {
    await openLanding(page, width);

    const heading = page.locator('#storybook-root h1');
    const line = page.getByTestId('home-dashboard-line');
    const nowSegment = page.locator('[data-segment="now"]');
    const weekSegment = page.locator('[data-segment="week"]');
    const pill = page.locator('[data-home-pill]');

    const initialHeading = await heading.boundingBox();
    const initialLine = await line.boundingBox();

    // Switching boards and folding/unfolding keep the heading and tab bar fixed on desktop,
    // without calling document.startViewTransition() or blocking pointer hover.
    for (const target of ['week', 'now'] as const) {
      const targetLoc = target === 'week' ? weekSegment : nowSegment;
      const beforeTarget = await targetLoc.boundingBox();
      await targetLoc.click();

      // New board mounts immediately without a view-transition stall.
      await expect(page.getByTestId(target === 'now' ? 'home-now' : 'home-week')).toBeVisible();
      await waitForBoardAnimations(page);

      const afterHeading = await heading.boundingBox();
      const afterLine = await line.boundingBox();
      const afterTarget = await targetLoc.boundingBox();
      expect(Math.abs(afterHeading!.y - initialHeading!.y)).toBeLessThan(1);
      expect(Math.abs(afterLine!.y - initialLine!.y)).toBeLessThan(1);
      expect(Math.abs(afterTarget!.x - beforeTarget!.x)).toBeLessThan(1);
      expect(Math.abs(afterTarget!.y - beforeTarget!.y)).toBeLessThan(1);

      // The shared pill aligns with the active segment and sits behind its label.
      const pillBox = await pill.boundingBox();
      expect(Math.abs(pillBox!.x - afterTarget!.x)).toBeLessThan(1.5);
      expect(Math.abs(pillBox!.width - afterTarget!.width)).toBeLessThan(1.5);
      const pillZ = await pill.evaluate((el) => Number(getComputedStyle(el).zIndex));
      const segZ = await targetLoc.evaluate((el) => Number(getComputedStyle(el).zIndex));
      expect(segZ).toBeGreaterThan(pillZ);
    }

    // Hover and fold/unfold: hover stays continuous (no top-layer pointer lock) and line stays put.
    const nowBox = await nowSegment.boundingBox();
    await page.mouse.move(nowBox!.x + nowBox!.width / 2, nowBox!.y + nowBox!.height / 2);
    await page.mouse.click(nowBox!.x + nowBox!.width / 2, nowBox!.y + nowBox!.height / 2);
    expect(await nowSegment.evaluate((el) => el.matches(':hover'))).toBe(true);
    await waitForBoardAnimations(page);
    await expect(page.getByTestId('home-now')).toHaveCount(0);

    const foldedHeading = await heading.boundingBox();
    const foldedLine = await line.boundingBox();
    expect(Math.abs(foldedHeading!.y - initialHeading!.y)).toBeLessThan(1);
    expect(Math.abs(foldedLine!.y - initialLine!.y)).toBeLessThan(1);

    // Click the exact same coordinates to unfold: button never moved out from under the cursor.
    await page.mouse.click(nowBox!.x + nowBox!.width / 2, nowBox!.y + nowBox!.height / 2);
    expect(await nowSegment.evaluate((el) => el.matches(':hover'))).toBe(true);
    await expect(page.getByTestId('home-now')).toBeVisible();
    await waitForBoardAnimations(page);

    const unfoldedLine = await line.boundingBox();
    expect(Math.abs(unfoldedLine!.y - initialLine!.y)).toBeLessThan(1);
    expect(await page.evaluate(() => window.__vtCalls)).toBe(0);
  });
}

test('keeps the last selection cleanly when a transition is interrupted mid-flight', async ({
  page,
}) => {
  await openLanding(page, 1180);
  await page.locator('[data-segment="week"]').click();
  // Deterministically freeze and seek running WAAPI animations to mid-flight (50ms) before
  // interrupting, avoiding wall-clock sleeps.
  const activeCount = await page.evaluate(() => {
    const dashboard = document.querySelector('[data-testid="home-dashboard"]');
    if (!dashboard) return 0;
    const animations = dashboard
      .getAnimations({ subtree: true })
      .filter((animation) => animation.effect?.getTiming().iterations !== Infinity);
    for (const animation of animations) {
      animation.pause();
      animation.currentTime = 50;
    }
    return animations.length;
  });
  expect(activeCount).toBeGreaterThan(0);

  await page.locator('[data-segment="now"]').click();
  await waitForBoardAnimations(page);
  await expect(page.getByTestId('home-now')).toBeVisible();
  await expect(page.getByTestId('home-week')).toHaveCount(0);
  await expect(page.locator('[data-segment="now"]')).toHaveAttribute('aria-expanded', 'true');
});

test('switches and folds immediately under reduced motion', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await openLanding(page, 1180);
  await page.locator('[data-segment="week"]').click();
  await expect(page.getByTestId('home-week')).toBeVisible();
  await expect(page.getByTestId('home-now')).toHaveCount(0);
  await page.getByTestId('home-dashboard-fold').click();
  await expect(page.getByTestId('home-week')).toHaveCount(0);
  expect(await page.evaluate(() => window.__vtCalls)).toBe(0);
});
