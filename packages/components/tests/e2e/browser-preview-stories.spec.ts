import { expect, test } from '@playwright/test';

test('Browser Preview stories render, complete their interactions and expose recovery states', async ({
  browser,
  request,
}, testInfo) => {
  test.setTimeout(240_000);
  const response = await request.get('/index.json');
  expect(response.ok()).toBe(true);
  const index = (await response.json()) as {
    entries: Record<string, { id: string; type: string }>;
  };
  const stories = Object.values(index.entries).filter(
    (entry) => entry.type === 'story' && entry.id.startsWith('sessions-browser-preview-')
  );
  expect(stories.length).toBeGreaterThan(0);
  for (const { id } of stories) {
    await test.step(id, async () => {
      // A fresh context also isolates next-themes, locale and resume-state caches.
      const context = await browser.newContext({
        baseURL: testInfo.project.use.baseURL,
        permissions: ['clipboard-read', 'clipboard-write'],
        viewport: {
          width:
            id.endsWith('--mobile-expired') || id.endsWith('--status-popover-narrow') ? 390 : 1000,
          height: 640,
        },
      });
      const page = await context.newPage();
      const errors: string[] = [];
      page.on('pageerror', (error) => errors.push(error.message));
      page.on('console', (message) => {
        // Storybook's dev iframe probes this optional mocking entry even when
        // no module mocks are configured. Do not hide other missing resources.
        if (
          message.location().url.endsWith('/vite-inject-mocker-entry.js') &&
          message.text().includes('404')
        )
          return;
        if (message.type() === 'error') errors.push(message.text());
      });
      try {
        await page.goto(`/iframe.html?id=${id}&viewMode=story`);
        await page.waitForFunction(() => {
          const preview = (
            window as typeof window & {
              __STORYBOOK_PREVIEW__?: { currentRender?: { phase?: string } };
            }
          ).__STORYBOOK_PREVIEW__;
          return preview?.currentRender?.phase === 'finished';
        });
        await expect(page.locator('#storybook-root input').first()).toBeVisible();
        if (/--(machine-offline|owner-required|archived-session)$/.test(id)) {
          await expect(page.getByRole('button', { name: 'Restore preview' })).toBeDisabled();
        }
        if (id.endsWith('--local-share-expired')) {
          const localPage = page
            .frameLocator('iframe')
            .getByRole('heading', { name: 'Your local app' });
          await expect(localPage).toBeVisible();
          await page.getByRole('button', { name: /Preview status/ }).click();
          await expect(page.getByRole('button', { name: 'Restore preview' })).toBeEnabled();
        }
        if (id.endsWith('--remote-expired')) {
          await expect(page.locator('iframe')).toHaveCount(0);
          await expect(page.getByRole('button', { name: 'Restore preview' })).toBeEnabled();
        }
        if (id.includes('--status-popover-')) {
          await expect(page.getByRole('dialog')).toBeVisible();
        }
        if (id.endsWith('--status-popover-local-failed') || id.endsWith('--long-diagnostic')) {
          const diagText = page.getByTestId('preview-diagnostic-text');
          const copyBtn = page.getByTestId('preview-diagnostic-copy');
          await expect(diagText).toBeVisible();
          await expect(copyBtn).toBeVisible();
          const expectedText = (await diagText.textContent()) ?? '';
          expect(expectedText.length).toBeGreaterThan(0);
          expect(
            await diagText.evaluate((el) => getComputedStyle(el).userSelect)
          ).toBe('text');
          expect(
            await copyBtn.evaluate((el) => getComputedStyle(el).userSelect)
          ).toBe('none');
          await copyBtn.focus();
          await page.keyboard.press(
            id.endsWith('--long-diagnostic') ? 'Space' : 'Enter'
          );
          await expect(copyBtn).toHaveAttribute('data-copied', 'true');
          expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(expectedText);
          await expect(page.getByRole('button', { name: 'Restore preview' })).toBeEnabled();
        }
        await page.evaluate(() => document.fonts.ready);
        await page.screenshot({ path: testInfo.outputPath(`${id}.png`), animations: 'disabled' });
        if (id === 'sessions-browser-preview-controller--empty') {
          const address = page.getByRole('textbox', { name: 'Address' });
          await address.fill('localhost:5173/dashboard?mode=dev');
          await address.press('Enter');
          await expect(page.getByText('Establishing a secure preview connection…')).toBeVisible();
          await expect(page.getByRole('dialog')).toHaveCount(0);
        }
        expect.soft(errors, `${id} browser errors`).toEqual([]);
      } finally {
        await context.close();
      }
    });
  }
});
