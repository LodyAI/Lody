import { expect, test, type Page } from '@playwright/test';

/**
 * Images on their way into Today (.agents/docs/today-rich-nodes.md §4), on the
 * `Today/Day stream › Image uploads` story, whose probe holds every
 * preparation and upload until the test settles it.
 */
const STORY = '/iframe.html?id=today-day-stream--image-uploads&viewMode=story';

async function open(page: Page) {
  await page.goto(STORY);
  // The probe sees the page once the controller registers it.
  await page.waitForFunction(() => {
    try {
      return window.__todayUploads!.nodes().length > 0;
    } catch {
      return false;
    }
  });
}

const assets = (page: Page) =>
  page.evaluate(() =>
    window.__todayUploads!.nodes().flatMap((node) => (node.asset ? [node.asset] : []))
  );

test('an upload shows its phases in place, writes nothing until stored, and retries under the same asset', async ({
  page,
}) => {
  await open(page);
  await page.evaluate(() => window.__todayUploads!.insert('Screenshots', 1));
  const pending = page.locator('[data-today-upload]');
  await expect(pending).toHaveAttribute('data-today-upload', 'preparing');
  await expect(pending.getByRole('status')).toHaveText('Compressing…');

  await page.waitForFunction(() => window.__todayUploads!.preparing === 1);
  await page.evaluate(() => window.__todayUploads!.prepared());
  await page.waitForFunction(() => window.__todayUploads!.calls.length === 1);
  await expect(pending).toHaveAttribute('data-today-upload', 'uploading');
  await page.evaluate(() => window.__todayUploads!.calls[0]!.progress(0.42));
  await expect(pending.getByRole('status')).toHaveText('Uploading 42%');
  expect(await assets(page)).toEqual([]);

  await page.evaluate(() => window.__todayUploads!.calls[0]!.fail());
  await expect(pending).toHaveAttribute('data-today-upload', 'failed');
  await expect(pending.getByRole('status')).toContainText('Upload failed');
  expect(await assets(page)).toEqual([]);

  await pending.getByRole('button', { name: 'Retry' }).click();
  await page.waitForFunction(() => window.__todayUploads!.calls.length === 2);
  const [first, second] = await page.evaluate(() =>
    window.__todayUploads!.calls.map((call) => call.assetId)
  );
  expect(second).toBe(first);
  await page.evaluate(() => window.__todayUploads!.calls[1]!.succeed());
  await expect(pending).toHaveAttribute('data-today-upload', 'stored');
  await expect(pending.getByRole('status')).toHaveText('Uploaded ✓');
  // The preview already holds the box the stored image takes.
  const before = (await pending.locator(':scope > div').boundingBox())!;

  const image = page.locator(`[data-today-image="${first}"]`);
  await expect(image).toBeVisible();
  await expect(pending).toHaveCount(0);
  expect(await assets(page)).toEqual([first]);
  const after = (await image.locator(':scope > div').first().boundingBox())!;
  expect(Math.abs(after.width - before.width)).toBeLessThanOrEqual(1);
  expect(Math.abs(after.height - before.height)).toBeLessThanOrEqual(1);
  // Stored: a quiet note says where.
  await image.hover();
  await expect(image.locator('[data-today-image-stored="cloud"]')).toHaveAttribute(
    'title',
    'Uploaded to the cloud; agents can read it'
  );

  // The write is one undo step.
  await page.evaluate(() => window.__todayUploads!.undo());
  expect(await assets(page)).toEqual([]);
});

test('a batch is written once all of its images are stored, and a removed upload never is', async ({
  page,
}) => {
  await open(page);
  await page.evaluate(() => window.__todayUploads!.insert('Screenshots', 3));
  await page.waitForFunction(() => window.__todayUploads!.preparing === 3);
  await page.evaluate(() => window.__todayUploads!.prepared());
  await page.waitForFunction(() => window.__todayUploads!.calls.length === 3);
  const pending = page.locator('[data-today-upload]');
  await expect(pending).toHaveCount(3);

  await page.evaluate(() => window.__todayUploads!.calls[0]!.succeed());
  await page.evaluate(() => window.__todayUploads!.calls[1]!.fail());
  const phase = (name: string) => page.locator(`[data-today-upload="${name}"]`);
  await expect(phase('failed')).toHaveCount(1);
  // The third is still uploading: the stored first one waits with it.
  await expect(phase('stored')).toHaveCount(1);
  await expect(phase('uploading')).toHaveCount(1);
  expect(await assets(page)).toEqual([]);

  await page.evaluate(() => window.__todayUploads!.calls[2]!.succeed());
  await expect(page.locator('[data-today-image]')).toHaveCount(2);
  const ids = await page.evaluate(() => window.__todayUploads!.calls.map((call) => call.assetId));
  expect((await assets(page)).sort()).toEqual([ids[0], ids[2]].sort());

  // The failed one stays until removed, and is never written.
  await expect(pending).toHaveCount(1);
  await pending.getByRole('button', { name: 'Remove' }).click();
  await expect(pending).toHaveCount(0);
  expect((await assets(page)).sort()).toEqual([ids[0], ids[2]].sort());
  expect(await page.evaluate(() => window.__todayUploads!.controller.uploads.count)).toBe(0);
});

test('Convert to task waits while an image for that node is still uploading', async ({ page }) => {
  await open(page);
  await page.evaluate(() => window.__todayUploads!.insert('Screenshots', 1));
  await expect(page.locator('[data-today-upload]')).toHaveCount(1);
  await page.evaluate(() => window.__todayUploads!.select('Screenshots'));
  await page.getByRole('button', { name: 'Convert to task' }).click();
  await expect(page.getByText('Images are still uploading. Convert once they are added.')).toBeVisible();
});

test('closing the page asks first while an upload is pending', async ({
  page,
}) => {
  await open(page);
  // Chromium shows an unload prompt only after the user has interacted with the page.
  await page.locator('[data-today-node]').first().click();
  await page.evaluate(() => window.__todayUploads!.insert('Screenshots', 1));
  await expect(page.locator('[data-today-upload]')).toHaveCount(1);
  const prompts: string[] = [];
  page.on('dialog', (dialog) => {
    prompts.push(dialog.type());
    void dialog.dismiss();
  });
  await page.close({ runBeforeUnload: true });
  await expect.poll(() => prompts).toEqual(['beforeunload']);
  expect(page.isClosed()).toBe(false);
});
