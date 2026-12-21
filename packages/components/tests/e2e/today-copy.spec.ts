import { expect, test, type Page } from '@playwright/test';

/**
 * Copying Today blocks for other apps, read back from the real clipboard
 * (.agents/docs/today-rich-nodes.md §5), on the `Today/Day stream › Copy with
 * images` story: lists, to-dos, code, a table, a captioned chart and a gallery
 * of 22 image-only nodes.
 */
const STORY = '/iframe.html?id=today-day-stream--copy-with-images&viewMode=story';

test.beforeEach(async ({ context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
});

async function open(page: Page) {
  await page.goto(STORY);
  await page.waitForFunction(() => Boolean(window.__todayCopy));
  await page.locator('[data-today-image] img:not([data-today-image-thumbhash])').first().waitFor();
}

/** Select nodes by text (`''`: the next gallery image), optionally waiting for their images. */
async function select(page: Page, texts: string[] | 'all', options: { ready?: boolean } = {}) {
  await page.evaluate(
    async ({ texts, ready }) => {
      const probe = window.__todayCopy!;
      if (texts === 'all') probe.selectAll();
      else probe.select(texts);
      if (ready) await probe.controller.prepareSelectionImages();
    },
    { texts, ready: options.ready ?? false }
  );
}

/** Hold every image read until `release`. */
async function holdImages(page: Page) {
  await page.evaluate(() => {
    const probe = window.__todayCopy!;
    probe.gate = new Promise<void>((resolve) => {
      (window as unknown as { releaseImages: () => void }).releaseImages = () => {
        probe.gate = null;
        resolve();
      };
    });
  });
}

const releaseImages = (page: Page) =>
  page.evaluate(() => (window as unknown as { releaseImages: () => void }).releaseImages());

/** Every format on the clipboard; images as `type:bytes`. */
function readClipboard(page: Page) {
  return page.evaluate(async () => {
    const out: Record<string, string> = {};
    for (const item of await navigator.clipboard.read()) {
      for (const type of item.types) {
        const blob = await item.getType(type);
        out[type] = type.startsWith('image/') ? `${blob.type}:${blob.size}` : await blob.text();
      }
    }
    return out;
  });
}

const inlineImages = (html: string | undefined) =>
  (html ?? '').match(/<img [^>]*src="data:image\/(?:jpeg|png);base64,/g)?.length ?? 0;

const statuses = (page: Page) => page.evaluate(() => window.__todayCopy!.statuses.map((s) => s.kind));

/** Wait until no asynchronous clipboard write is still running. */
async function writesSettled(page: Page) {
  await page.waitForFunction(() =>
    window.__todayCopy!.writes.every((write) => write.state !== 'pending')
  );
  return page.evaluate(() => window.__todayCopy!.writes.map((write) => write.state));
}

const copy = (page: Page) => page.keyboard.press('ControlOrMeta+c');

test('a copy carries HTML with the structure and prepared images inline, at most 20', async ({
  page,
}) => {
  await open(page);
  await select(page, 'all', { ready: true });
  await copy(page);
  const clip = await readClipboard(page);
  const html = clip['text/html']!;
  // 23 images: the first 20 inline, the rest as link lines to their nodes.
  expect(inlineImages(html)).toBe(20);
  expect(html.match(/Image: image \(Open in Lody\)/g)).toHaveLength(3);
  expect(html).toContain('<ul><li>Plan<ul><li>☐ Ship copy</li><li>☑ Write tests</li></ul></li>');
  expect(html).toMatch(/<pre[^>]*><code class="language-ts">const a = 1 &lt; 2;<\/code><\/pre>/);
  expect(html).toMatch(/<table[^>]*><thead><tr><th[^>]*>Name<\/th><th[^>]*>Value<\/th>/);
  expect(html).toContain('alt="p95 week"');
  expect(clip['text/plain']).toMatch(/\[Image: p95 week\]\(lody:\/\/today\/[^)]*focus=/);
  expect(clip['image/png']).toBeUndefined();
  expect(await statuses(page)).toEqual(['copied']);
  expect(await page.evaluate(() => window.__todayCopy!.writes.length)).toBe(0);
});

test('only images copied also carry the first as image/png; text with an image never does', async ({
  page,
}) => {
  await open(page);
  await select(page, [''], { ready: true });
  await copy(page);
  expect(await writesSettled(page)).toEqual(['ok']);
  const only = await readClipboard(page);
  expect(only['image/png']).toMatch(/^image\/png:\d+$/);
  expect(inlineImages(only['text/html'])).toBe(1);

  await select(page, ['Latency chart'], { ready: true });
  await copy(page);
  await writesSettled(page);
  const mixed = await readClipboard(page);
  expect(mixed['image/png']).toBeUndefined();
  expect(inlineImages(mixed['text/html'])).toBe(1);
  expect(mixed['text/html']).toContain('Latency chart');
});

test('a copy pastes back into Today losslessly, before and after the image upgrade', async ({
  page,
}) => {
  await open(page);
  const before = await page.evaluate(() => window.__todayCopy!.nodes());
  const chart = before.find((node) => node.text === 'Latency chart')!;
  await select(page, ['Plan', 'Latency chart'], { ready: true });
  await copy(page);
  await select(page, ['Gallery']);
  await page.keyboard.press('ControlOrMeta+v');
  await expect
    .poll(() => page.evaluate(() => window.__todayCopy!.nodes().length))
    .toBe(before.length + 4);
  const synced = await page.evaluate(() => window.__todayCopy!.nodes());
  expect(synced.filter((node) => node.text === 'Write tests')).toEqual([
    { text: 'Write tests', todo: 'done' },
    { text: 'Write tests', todo: 'done' },
  ]);
  expect(synced.filter((node) => node.asset === chart.asset && node.text === 'Latency chart'))
    .toHaveLength(2);

  // Only a gallery image, not ready: the upgrade replaces the clipboard with
  // HTML and a picture, and Today still pastes the node itself.
  await holdImages(page);
  await page.evaluate(() => {
    // A fresh surface has nothing prepared; the gallery shares the chart's bytes.
    window.__todayCopy!.controller.imageEnv = { ...window.__todayCopy!.controller.imageEnv! };
  });
  await select(page, ['']);
  await copy(page);
  await releaseImages(page);
  expect(await writesSettled(page)).toEqual(['ok']);
  const upgraded = await readClipboard(page);
  expect(upgraded['image/png']).toMatch(/^image\/png:/);
  expect(upgraded['application/x-lody-today+json']).toBeUndefined();
  const count = synced.length;
  await select(page, ['Gallery']);
  await page.keyboard.press('ControlOrMeta+v');
  await expect.poll(() => page.evaluate(() => window.__todayCopy!.nodes().length)).toBe(count + 1);
  const pasted = await page.evaluate(() => window.__todayCopy!.nodes());
  expect(pasted.filter((node) => node.asset === chart.asset)).toHaveLength(
    synced.filter((node) => node.asset === chart.asset).length + 1
  );
});

test('images not ready at copy time are links first, then the HTML gains them', async ({ page }) => {
  await open(page);
  await holdImages(page);
  await select(page, ['Plan', 'Latency chart']);
  await copy(page);
  const first = await readClipboard(page);
  expect(first['text/plain']).toContain('Plan');
  expect(inlineImages(first['text/html'])).toBe(0);
  expect(first['text/html']).toContain('Image: p95 week (Open in Lody)');
  await expect.poll(() => statuses(page)).toEqual(['preparing']);
  await expect(page.getByText('Text copied. Adding 1 images…')).toBeVisible();

  await releaseImages(page);
  expect(await writesSettled(page)).toEqual(['ok']);
  const upgraded = await readClipboard(page);
  expect(inlineImages(upgraded['text/html'])).toBe(1);
  expect(upgraded['text/html']).toContain('Write tests');
  expect(await statuses(page)).toEqual(['preparing', 'copied']);
});

test('a second copy cancels the first one’s upgrade', async ({ page }) => {
  await open(page);
  await holdImages(page);
  await select(page, ['Latency chart']);
  await copy(page);
  await select(page, ['Plan']);
  await copy(page);
  await releaseImages(page);
  expect(await writesSettled(page)).toEqual(['error']);
  const clip = await readClipboard(page);
  expect(clip['text/plain']).toContain('Plan');
  expect(clip['text/plain']).not.toContain('Latency');
  expect(await statuses(page)).toContain('superseded');
});

test('Skip images keeps the text payload, and nothing is written later', async ({ page }) => {
  await open(page);
  await holdImages(page);
  await select(page, ['Plan', 'Latency chart']);
  await copy(page);
  await page.getByRole('button', { name: 'Skip images' }).click();
  await expect(page.getByText('Copied (images as links)')).toBeVisible();
  await releaseImages(page);
  expect(await writesSettled(page)).toEqual(['error']);
  const clip = await readClipboard(page);
  expect(inlineImages(clip['text/html'])).toBe(0);
  expect(clip['text/html']).toContain('Image: p95 week (Open in Lody)');
  expect(await statuses(page)).toEqual(['preparing', 'skipped']);
});

test('losing focus aborts the image upgrade', async ({ page }) => {
  await open(page);
  await holdImages(page);
  await select(page, ['Plan', 'Latency chart']);
  await copy(page);
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  await releaseImages(page);
  expect(await writesSettled(page)).toEqual(['error']);
  const clip = await readClipboard(page);
  expect(inlineImages(clip['text/html'])).toBe(0);
  expect(await statuses(page)).toEqual(['aborted']);
  await expect(page.getByText('Images were not added. Copy again to include them')).toBeVisible();
});

test('Copy without images writes link lines and never adds images', async ({ page }) => {
  await open(page);
  await select(page, ['Plan', 'Latency chart'], { ready: true });
  await page.getByRole('button', { name: 'Copy without images' }).click();
  const clip = await readClipboard(page);
  expect(inlineImages(clip['text/html'])).toBe(0);
  expect(clip['text/html']).toContain('Image: p95 week (Open in Lody)');
  expect(clip['text/plain']).toContain('[Image: p95 week](lody://today/');
  expect(await page.evaluate(() => window.__todayCopy!.writes.length)).toBe(0);
});
