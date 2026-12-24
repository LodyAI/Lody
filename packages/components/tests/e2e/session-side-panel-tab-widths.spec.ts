import { expect, test } from '@playwright/test';

const frame = '[data-testid="side-panel-story-frame"]';
const unifiedStory = '/iframe.html?id=sessions-sessionsidepaneltabbar--unified-tabs&viewMode=story';

test('keeps readable tabs and scrolls overflow with close buttons visible without hover', async ({
  page,
}) => {
  await page.goto(unifiedStory);
  const list = page.locator('[data-lody-side-panel-tab-list="true"]');
  const tabs = list.getByRole('tab');
  const viewport = page.locator(frame).locator('[data-scroll-area-viewport]');
  await expect(tabs).toHaveCount(6, { timeout: 60_000 });
  await page.locator(frame).evaluate((element) => {
    (element as HTMLElement).style.width = '360px';
  });
  await expect
    .poll(() =>
      list.evaluate((el) =>
        Math.min(
          ...Array.from(
            el.querySelectorAll('[role="tab"]'),
            (tab) => tab.getBoundingClientRect().width
          )
        )
      )
    )
    .toBeGreaterThanOrEqual(72);
  await expect
    .poll(() => viewport.evaluate((el) => el.scrollWidth - el.clientWidth))
    .toBeGreaterThan(0);
  const first = list.getByRole('tab', { name: 'Files', exact: true });
  await first.scrollIntoViewIfNeeded();
  await page.mouse.move(0, 0);
  await expect(first).toHaveAttribute('aria-selected', 'false');
  const close = first.getByRole('button', { name: 'Close Files' });
  await expect
    .poll(async () => Number(await close.evaluate((el) => getComputedStyle(el).opacity)))
    .toBeGreaterThan(0);
  await expect(list.getByRole('tab', { name: '(fork) Fix login race' })).toHaveAttribute(
    'title',
    '(fork) Fix login race'
  );
  await expect
    .poll(() => viewport.evaluate((el) => getComputedStyle(el).maskImage))
    .not.toBe('none');
});

test('keeps the All Changes close button inside a 59px strip after narrowing', async ({ page }) => {
  await page.goto(unifiedStory);
  const list = page.locator('[data-lody-side-panel-tab-list="true"]');
  const tabs = list.getByRole('tab');
  const viewport = page.locator(frame).locator('[data-scroll-area-viewport]');
  const changes = list.getByRole('tab', { name: 'All Changes', exact: true });
  await changes.click();
  await expect(changes).toHaveAttribute('aria-selected', 'true');
  // Reproduce the viewport left by native Windows caption and panel controls.
  await viewport.evaluate((el) => {
    const root = el.parentElement!;
    root.style.flex = '0 0 59px';
    root.style.width = '59px';
  });
  await expect.poll(() => viewport.evaluate((el) => el.clientWidth)).toBe(59);
  await page.mouse.move(0, 0);
  const close = changes.getByRole('button', { name: 'Close All Changes' });
  await expect(changes).toBeInViewport({ ratio: 1 });
  await expect(close).toBeInViewport({ ratio: 1 });
  await expect.poll(() => viewport.evaluate((el) => getComputedStyle(el).maskImage)).toBe('none');
  await close.click();
  await expect(tabs).toHaveCount(5);
  await expect(list.getByRole('tab', { selected: true })).toHaveAccessibleName(
    '(fork) Review tests'
  );
  // Select a file tab with a dirty indicator; its close target must also fit.
  const dirty = list.getByRole('tab', { name: 'app.tsx', exact: true });
  await dirty.click();
  await expect(dirty).toHaveAttribute('aria-selected', 'true');
  await expect(dirty.getByRole('button', { name: 'Close app.tsx' })).toBeInViewport({ ratio: 1 });
});

test('keeps both members of a compressed device split selectable', async ({ page }) => {
  await page.goto('/iframe.html?id=sessions-sessionsidepaneltabbar--device-split&viewMode=story');
  await page.locator(frame).evaluate((element) => {
    (element as HTMLElement).style.width = '450px';
  });
  const group = page.getByRole('group');
  const ios = group.getByRole('tab', { name: 'iOS Simulator' });
  const android = group.getByRole('tab', { name: 'Android Emulator' });
  await expect(ios).toHaveAttribute('aria-selected', 'true');
  await android.click();
  await expect(android).toHaveAttribute('aria-selected', 'true');
  await expect(android.getByRole('button', { name: 'Close Android Emulator' })).toBeVisible();
  await expect(ios).toBeVisible();
});
