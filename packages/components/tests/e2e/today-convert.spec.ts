import { expect, test } from '@playwright/test';

/**
 * "Convert to task" with images (.agents/docs/today-rich-nodes.md §4), on the
 * `Today/Day stream › Convert with images` story: a to-do with a code block, a
 * table, a cloud image and an image kept on another machine. Its dialog shows
 * the prompt the real dialog is seeded with and the real image strip.
 */
const STORY = '/iframe.html?id=today-day-stream--convert-with-images&viewMode=story';

test('Convert to task carries the node, its blocks and image links, and shows the images', async ({
  page,
}) => {
  await page.goto(STORY);
  await page.waitForFunction(() => Boolean(window.__todayCopy));
  await page.locator('[data-today-image] img:not([data-today-image-thumbhash])').first().waitFor();
  await page.evaluate(() => window.__todayCopy!.select(['Ship the chart']));
  await page.getByRole('button', { name: 'Convert to task' }).click();
  const dialog = page.getByTestId('today-convert-dialog');
  await expect(dialog).toBeVisible();

  const prompt = (await dialog.getByTestId('today-convert-prompt').textContent())!;
  const lines = prompt.split('\n');
  expect(lines.slice(0, 9)).toEqual([
    '[ ] Ship the chart',
    '```ts',
    'retry(() => a < b)',
    '```',
    '| Metric | p95 |',
    '| --- | --: |',
    '| load | 42 ms |',
    expect.stringMatching(/^- Before$/),
    expect.stringMatching(/^ {2}!\[before\]\(lody:\/\/today\/demo-user\/2026-11-14\?workspace=ws&focus=/),
  ]);
  expect(lines[9]).toMatch(/^- !\[\]\(lody:\/\/today\/demo-user\/2026-11-14\?workspace=ws&focus=/);
  expect(prompt).toContain('lody_today tool with action getImage and target set to that link');
  expect(prompt).toContain('lody today image get <link> --out <path>');

  // Both images are listed; the one kept on another machine is flagged with a switch.
  await expect(dialog.locator('[data-today-convert-thumb]')).toHaveCount(2);
  await expect(dialog.locator('img[data-today-convert-thumb]')).toHaveCount(1);
  await expect(dialog.locator('[data-today-convert-images-count]')).toHaveText(
    '2 images go to the agent with the task (no re-upload)'
  );
  const warning = dialog.locator('[data-today-convert-images-warning]');
  await expect(warning).toContainText('1 image is stored only on another machine');
  await warning.getByRole('button', { name: 'Use another machine' }).click();
  await expect(dialog.getByRole('combobox', { name: 'Machine' })).toHaveValue('other-mac');
  await expect(warning).toHaveCount(0);
});
