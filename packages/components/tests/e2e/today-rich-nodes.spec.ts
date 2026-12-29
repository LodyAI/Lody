import { expect, test, type Page } from '@playwright/test';

/**
 * Today code blocks and tables in real layout, on the `Today/Day stream ›
 * Code tables and node links` story (.agents/docs/today-rich-nodes.md §4).
 */
const STORY = '/iframe.html?id=today-day-stream--code-tables-and-node-links&viewMode=story';

async function open(page: Page) {
  await page.goto(STORY);
  const table = page.locator('[data-today-table]').first();
  await table.waitFor();
  await table.scrollIntoViewIfNeeded();
  return table;
}

/** Every cell's box, rounded to the pixel. */
function cellBoxes(page: Page) {
  return page.$$eval('[data-today-table] [data-today-table-cell]', (cells) =>
    cells.map((cell) => {
      const box = cell.getBoundingClientRect();
      return [
        (cell as HTMLElement).dataset.todayTableCell,
        Math.round(box.left),
        Math.round(box.top),
        Math.round(box.width),
        Math.round(box.height),
      ];
    })
  );
}

test('editing a table cell keeps every cell where it was', async ({ page }) => {
  const table = await open(page);
  const resting = await cellBoxes(page);
  const tableBox = await table.boundingBox();

  await page.locator('[data-today-table-cell="2:0"]').click();
  await expect(page.locator('[data-today-table] textarea')).toBeFocused();
  expect(await cellBoxes(page)).toEqual(resting);

  await page.keyboard.press('Tab');
  await expect(page.locator('[data-today-table-cell="2:1"] textarea')).toBeFocused();
  expect(await cellBoxes(page)).toEqual(resting);

  await page.keyboard.press('Escape');
  await expect(page.locator('[data-today-table] textarea')).toHaveCount(0);
  expect(await cellBoxes(page)).toEqual(resting);
  expect(await table.boundingBox()).toEqual(tableBox);
});

test('a table cell edits in place: Enter writes it, Tab on the last cell adds a row', async ({
  page,
}) => {
  await open(page);
  await page.locator('[data-today-table-cell="1:1"]').click();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.type('40 ms');
  await page.keyboard.press('Enter');
  await expect(page.locator('[data-today-table-cell="1:1"]')).toHaveText('40 ms');
  await expect(page.locator('[data-today-table] textarea')).toHaveCount(0);

  await page.locator('[data-today-table-cell="2:2"]').click();
  await page.keyboard.press('Tab');
  await expect(page.locator('[data-today-table-cell="3:0"] textarea')).toBeFocused();
  await page.keyboard.type('ap-south');
  await page.keyboard.press('Enter');
  await expect(page.locator('[data-today-table-cell="3:0"]')).toHaveText('ap-south');
});

test('the "+" after a day ending in a code block adds an empty node and edits it', async ({
  page,
}) => {
  await open(page);
  const rows = page.locator('[data-today-date] [data-today-node]');
  const before = await rows.count();
  const add = page.locator('[data-today-add-node]');
  await add.scrollIntoViewIfNeeded();
  await add.click();
  await expect(rows).toHaveCount(before + 1);
  const editor = rows.last().locator('[contenteditable="true"]');
  await expect(editor).toBeFocused();
  await expect(rows.last().locator('[data-today-code-editor]')).toHaveCount(0);
  await page.keyboard.type('next step');
  await expect(rows.last()).toContainText('next step');
  // The new node is empty until typed into, so no second "+" waits under it.
  await expect(add).toHaveCount(1);
});

/** Edit the day's last node, a code block, with the caret at its very end. */
async function editLastCode(page: Page) {
  await open(page);
  const rows = page.locator('[data-today-date] [data-today-node]');
  const code = rows.last().locator('pre');
  await code.scrollIntoViewIfNeeded();
  await code.click();
  const editor = page.locator('[data-today-code-editor]');
  await expect(editor).toBeFocused();
  await page.keyboard.press('ControlOrMeta+End');
  return { rows, count: await rows.count(), editor };
}

for (const [name, keys] of [
  ['Mod+Enter', ['ControlOrMeta+Enter']],
  ['ArrowDown on the last line', ['ArrowDown']],
  ['ArrowRight at the very end', ['ArrowRight']],
  ['Enter on an empty trailing line twice', ['Enter', 'Enter', 'Enter']],
] as const) {
  test(`${name} leaves the last code block for a new text node`, async ({ page }) => {
    const { rows, count } = await editLastCode(page);
    const code = await rows
      .nth(count - 1)
      .locator('[data-today-code-editor]')
      .innerText();
    for (const key of keys) await page.keyboard.press(key);
    await expect(rows).toHaveCount(count + 1);
    await expect(rows.last().locator('[contenteditable="true"]')).toBeFocused();
    await expect(rows.last().locator('pre')).toHaveCount(0);
    // Triple Enter takes its two blank lines back out of the code.
    const lines = code.replace(/\n$/, '').split('\n').length;
    await expect(rows.nth(count - 1)).toContainText(`Show all ${lines} lines`);
  });
}

test('Esc leaves a code block for its node selected', async ({ page }) => {
  const { rows, count } = await editLastCode(page);
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-today-code-editor]')).toHaveCount(0);
  await expect(rows).toHaveCount(count);
  await expect(rows.last()).toHaveAttribute('aria-selected', 'true');
});

/** Open a row's "⋯" menu and pick `kind` in its Turn into group. */
async function turnInto(page: Page, row: ReturnType<Page['locator']>, kind: string) {
  await row.hover();
  await row.locator('[data-today-more]').first().click();
  await page
    .getByRole('group', { name: 'Turn into' })
    .getByRole('menuitem', { name: kind, exact: true })
    .click();
}

test('Turn into › Table makes an empty node a 2×2 table editing its first header cell', async ({
  page,
}) => {
  await open(page);
  const add = page.locator('[data-today-add-node]');
  await add.scrollIntoViewIfNeeded();
  await add.click();
  const rows = page.locator('[data-today-date] [data-today-node]');
  const row = rows.last();
  await page.keyboard.press('Escape');
  await turnInto(page, row, 'Table');
  await expect(row.locator('[data-today-table-cell]')).toHaveCount(4);
  await expect(row.locator('[data-today-table-cell="0:0"] textarea')).toBeFocused();
  await page.keyboard.type('Owner');
  await page.keyboard.press('Tab');
  await page.keyboard.type('Due');
  await page.keyboard.press('Enter');
  await expect(row.locator('[data-today-table-cell="0:0"]')).toHaveText('Owner');
  await expect(row.locator('[data-today-table-cell="0:1"]')).toHaveText('Due');

  // Back to text keeps the table's Markdown.
  await turnInto(page, row, 'Text');
  await expect(row.locator('[data-today-table]')).toHaveCount(0);
  await expect(row).toContainText('| Owner | Due |');
});

test('clicking another cell in the same table keeps the current edit and Escape cancels only the active cell', async ({
  page,
}) => {
  await open(page);
  const add = page.locator('[data-today-add-node]');
  await add.scrollIntoViewIfNeeded();
  await add.click();
  const row = page.locator('[data-today-date] [data-today-node]').last();
  await page.keyboard.press('Escape');
  await turnInto(page, row, 'Table');
  await expect(row.locator('[data-today-table-cell="0:0"] textarea')).toBeFocused();
  await page.keyboard.type('Owner');

  // Click the second header cell without pressing Enter or Tab.
  await row.locator('[data-today-table-cell="0:1"]').click();
  await expect(row.locator('[data-today-table-cell="0:1"] textarea')).toBeFocused();
  await expect(row.locator('[data-today-table-cell="0:0"]')).toHaveText('Owner');

  await page.keyboard.type('Due');
  await page.keyboard.press('Enter');
  await expect(row.locator('[data-today-table-cell="0:0"]')).toHaveText('Owner');
  await expect(row.locator('[data-today-table-cell="0:1"]')).toHaveText('Due');

  // Clicking back confirms the edit stayed; Escape cancels only the active cell.
  await row.locator('[data-today-table-cell="0:0"]').click();
  await expect(row.locator('[data-today-table-cell="0:0"] textarea')).toHaveValue('Owner');
  await row.locator('[data-today-table-cell="0:1"]').click();
  await expect(row.locator('[data-today-table-cell="0:1"] textarea')).toBeFocused();
  await page.keyboard.type(' extra');
  await page.keyboard.press('Escape');
  await expect(row.locator('[data-today-table] textarea')).toHaveCount(0);
  await expect(row.locator('[data-today-table-cell="0:0"]')).toHaveText('Owner');
  await expect(row.locator('[data-today-table-cell="0:1"]')).toHaveText('Due');

  await turnInto(page, row, 'Text');
  await expect(row.locator('[data-today-table]')).toHaveCount(0);
  await expect(row).toContainText('| Owner | Due |');
});

test('Turn into › Table takes GFM text as the table, and other text as its first header cell', async ({
  page,
}) => {
  await open(page);
  const rows = page.locator('[data-today-date] [data-today-node]');
  const results = rows.filter({ hasText: 'Results' }).first();
  await turnInto(page, results, 'Table');
  await expect(results.locator('[data-today-table-cell]')).toHaveCount(1);
  await expect(results.locator('[data-today-table-cell="0:0"]')).toHaveText('Results');
});

test('typing a GFM header row and Enter makes a table, editing its first body cell', async ({
  page,
}) => {
  await open(page);
  const add = page.locator('[data-today-add-node]');
  await add.scrollIntoViewIfNeeded();
  await add.click();
  const row = page.locator('[data-today-date] [data-today-node]').last();
  await page.keyboard.type('| Owner | Due |');
  await page.keyboard.press('Enter');
  await expect(row.locator('[data-today-table-cell="0:0"]')).toHaveText('Owner');
  await expect(row.locator('[data-today-table-cell="0:1"]')).toHaveText('Due');
  await expect(row.locator('[data-today-table-cell="1:0"] textarea')).toBeFocused();
  await page.keyboard.type('Ada');
  await page.keyboard.press('Tab');
  await page.keyboard.type('Fri');
  await page.keyboard.press('Enter');
  await expect(row.locator('[data-today-table-cell="1:1"]')).toHaveText('Fri');

  // The row/column actions show beside the clicked cell's row, with no hover needed.
  const actions = row.getByRole('button', { name: 'Row and column actions' });
  await row.locator('[data-today-table-cell="1:0"]').click();
  await page.keyboard.press('Escape');
  await expect(actions).toHaveCount(0);
  await row.locator('[data-today-table-cell="1:0"]').click();
  await actions.click();
  await page.getByRole('menuitem', { name: 'Insert row below' }).click();
  await expect(row.locator('[data-today-table-cell]')).toHaveCount(6);
});

test('a code block language can be picked, typed freely with Enter, and cleared to plain text', async ({
  page,
}) => {
  await open(page);
  const row = page.locator('[data-today-date] [data-today-node]').filter({ hasText: 'migrate' });
  const language = row.getByRole('button', { name: 'Code language' });
  await expect(language).toHaveText('sh');
  // A compact label in the header, never a full-width field.
  expect((await language.boundingBox())!.width).toBeLessThan(80);

  await language.click();
  await page.getByRole('option', { name: 'python', exact: true }).click();
  await expect(language).toHaveText('python');

  // Enter takes the first match...
  await language.click();
  const search = page.getByRole('combobox', { name: 'Language', exact: true });
  await expect(search).toBeFocused();
  await page.keyboard.type('rus');
  await page.keyboard.press('Enter');
  await expect(language).toHaveText('rust');

  // ...or the typed word when no language matches it.
  await language.click();
  await expect(search).toBeFocused();
  await page.keyboard.type('zig');
  await page.keyboard.press('Enter');
  await expect(language).toHaveText('zig');

  // While the block is being edited too.
  await row.locator('pre').click();
  await expect(page.locator('[data-today-code-editor]')).toBeFocused();
  await row.getByRole('button', { name: 'Code language' }).click();
  await page.getByRole('option', { name: 'Plain text' }).click();
  await expect(row.getByRole('button', { name: 'Code language' })).toHaveText('Plain text');
});

/** A box rounded to the pixel. */
async function box(locator: ReturnType<Page['locator']>) {
  const rect = await locator.evaluate((element) => {
    const { left, top, width, height } = element.getBoundingClientRect();
    return [left, top, width, height].map(Math.round);
  });
  return rect;
}

test('editing a multi-line code block keeps its box and the next row where they were', async ({
  page,
}) => {
  await open(page);
  const rows = page.locator('[data-today-date] [data-today-node]');
  const row = rows.filter({ hasText: 'retryJoin' }).first();
  const frame = row.locator('[data-today-code]');
  const next = rows.filter({ hasText: 'Results' }).first();
  await frame.scrollIntoViewIfNeeded();
  const resting = await box(frame);
  const nextTop = (await box(next))[1];

  await row.locator('pre').click();
  await expect(page.locator('[data-today-code-editor]')).toBeFocused();
  expect(await box(frame)).toEqual(resting);
  expect((await box(next))[1]).toBe(nextTop);

  await page.keyboard.type('x');
  expect(await box(frame)).toEqual(resting);
  expect((await box(next))[1]).toBe(nextTop);
  await page.keyboard.press('Backspace');

  await page.keyboard.press('Escape');
  await expect(page.locator('[data-today-code-editor]')).toHaveCount(0);
  expect(await box(frame)).toEqual(resting);
  expect((await box(next))[1]).toBe(nextTop);
});

test('a code block is highlighted while it is edited too', async ({ page }) => {
  await open(page);
  const row = page
    .locator('[data-today-date] [data-today-node]')
    .filter({ hasText: 'retryJoin' })
    .first();
  const colors = () =>
    row.evaluate(
      (element) =>
        new Set(
          [...element.querySelectorAll('[data-today-code-tokens] span')].map(
            (span) => getComputedStyle(span).color
          )
        ).size
    );
  await row.locator('pre').first().waitFor();
  await expect.poll(colors).toBeGreaterThan(2);
  await row.locator('pre').first().click();
  await expect(page.locator('[data-today-code-editor]')).toBeFocused();
  await page.keyboard.type(' const');
  await expect(row.locator('[data-today-code-tokens]')).toContainText('const');
  await expect.poll(colors).toBeGreaterThan(2);
});

test('an IME preedit in a code block stays visible until it commits', async ({ page }) => {
  await open(page);
  const row = page
    .locator('[data-today-date] [data-today-node]')
    .filter({ hasText: 'retryJoin' })
    .first();
  await row.locator('pre').first().click();
  const editor = page.locator('[data-today-code-editor]');
  await expect(editor).toBeFocused();
  const ink = () => editor.evaluate((element) => getComputedStyle(element).color);
  const transparent = await ink();
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.imeSetComposition', { text: 'ちゅう', selectionStart: 3, selectionEnd: 3 });
  await expect(editor).toContainText('ちゅう');
  expect(await ink()).not.toBe(transparent);
  await expect(row.locator('[data-today-code-tokens]')).toBeHidden();
  await cdp.send('Input.insertText', { text: '中' });
  await expect(row.locator('[data-today-code-tokens]')).toContainText('中');
  await expect(row.locator('[data-today-code-tokens]')).toBeVisible();
});

/** A published chat answer whose `ts` block reads `const selected = [...]`. */
const CHAT = '/iframe.html?id=pages-sessionsharepage--published&viewMode=story';

/** The colour of each token whose text is one of `words`, inside `container`. */
const tokenColours = (container: ReturnType<Page['locator']>, words: string[]) =>
  container.evaluate(
    (element, wanted) =>
      Object.fromEntries(
        wanted.map((word) => {
          const span = [...element.querySelectorAll('span')].find(
            (candidate) => candidate.children.length === 0 && candidate.textContent?.trim() === word
          );
          return [word, span ? getComputedStyle(span).color : null];
        })
      ),
    words
  );

for (const theme of ['light', 'dark'] as const) {
  test(`code tokens in Today take the chat code block's ${theme} colours`, async ({ page }) => {
    const words = ['const', '='];
    await page.goto(`${CHAT}&globals=theme:${theme}`);
    const chat = page.locator('.markdown-renderer [data-streamdown="code-block"]').first();
    await expect
      .poll(async () => (await tokenColours(chat, words)).const, { timeout: 20_000 })
      .not.toBeNull();
    const expected = await tokenColours(chat, words);

    await page.goto(`${STORY}&globals=theme:${theme}`);
    const today = page
      .locator('[data-today-date] [data-today-node]')
      .filter({ hasText: 'retryJoin' })
      .locator('[data-today-code-tokens]');
    await expect
      .poll(async () => (await tokenColours(today, words)).const, { timeout: 20_000 })
      .not.toBeNull();
    expect(await tokenColours(today, words)).toEqual(expected);
  });
}

test('the language menu is a compact list that scrolls to the current language', async ({
  page,
}) => {
  await open(page);
  const row = page
    .locator('[data-today-date] [data-today-node]')
    .filter({ hasText: 'retryJoin' })
    .first();
  await row.getByRole('button', { name: 'Code language' }).click();
  const list = page.getByRole('listbox');
  await expect(list).toBeVisible();
  const popup = await list.evaluate((element) => {
    const { width, height } = element.parentElement!.getBoundingClientRect();
    return { width, height };
  });
  expect(popup.width).toBeLessThanOrEqual(220);
  expect(popup.height).toBeLessThanOrEqual(280);
  await expect(page.getByRole('option', { name: 'ts', exact: true })).toBeInViewport();
});

test("the active cell's actions sit in a gutter past the table, over no cell", async ({ page }) => {
  const table = await open(page);
  const grid = table.locator('table');
  for (const at of ['1:1', '0:0', '2:2']) {
    await page.locator(`[data-today-table-cell="${at}"]`).click();
    const actions = table.getByRole('button', { name: 'Row and column actions' });
    await expect(actions).toBeVisible();
    const button = (await actions.boundingBox())!;
    const box = (await grid.boundingBox())!;
    expect(button.x).toBeGreaterThanOrEqual(box.x + box.width);
    await page.keyboard.press('Escape');
  }
});

test('code shows no ligatures, in the highlighted lines and in the editor', async ({ page }) => {
  await open(page);
  const row = page
    .locator('[data-today-date] [data-today-node]')
    .filter({ hasText: 'retryJoin' })
    .first();
  const ligatures = (selector: string) =>
    row.locator(selector).evaluate((element) => getComputedStyle(element).fontVariantLigatures);
  expect(await ligatures('[data-today-code-tokens]')).toBe('none');
  await row.locator('pre').first().click();
  expect(await ligatures('[data-today-code-editor]')).toBe('none');
  expect(await ligatures('[data-today-code-tokens]')).toBe('none');
});

/** The `Today/Day stream › Images` story: a wide chart, a tall screenshot at 320 px. */
const IMAGES = '/iframe.html?id=today-day-stream--images&viewMode=story';

async function openImage(page: Page, text: string) {
  await page.goto(IMAGES);
  const row = page.locator('[data-today-date] [data-today-node]').filter({ hasText: text }).first();
  const image = row.locator('[data-today-image]');
  await image.locator('img:not([data-today-image-thumbhash])').first().waitFor();
  await image.scrollIntoViewIfNeeded();
  return { row, image };
}

const widthOf = async (locator: ReturnType<Page['locator']>) =>
  Math.round((await locator.boundingBox())!.width);

/** Press a handle and move it by `dx` in steps, leaving the button down. */
async function dragBy(page: Page, handle: ReturnType<Page['locator']>, dx: number) {
  const box = (await handle.boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  for (let step = 1; step <= 8; step++) await page.mouse.move(x + (dx * step) / 8, y);
}

test('hovering an image shows its side handles without moving anything', async ({ page }) => {
  const { row, image } = await openImage(page, 'Latency chart');
  const next = page
    .locator('[data-today-date] [data-today-node]')
    .filter({ hasText: 'Settings screenshot' })
    .first();
  const before = [await image.boundingBox(), await next.boundingBox()];
  const handle = image.locator('[data-today-image-handle="right"]');
  await expect(handle).toHaveCSS('opacity', '0');
  await image.hover();
  await expect(handle).toHaveCSS('opacity', '1');
  await expect(image.locator('[data-today-image-handle="left"]')).toHaveCSS('opacity', '1');
  expect([await image.boundingBox(), await next.boundingBox()]).toEqual(before);
  await expect(row.locator('[data-today-image-resize]')).toHaveCount(0);
});

test('dragging a side handle resizes the image as one undo step, with a live width', async ({
  page,
}) => {
  const { row, image } = await openImage(page, 'Latency chart');
  const start = await widthOf(image);
  const ratio = start / (await image.boundingBox())!.height;
  await image.hover();
  await dragBy(page, image.locator('[data-today-image-handle="right"]'), -200);
  await expect(image.locator('[data-today-image-width]')).toHaveText(`${start - 200} px`);
  expect(await widthOf(image)).toBe(start - 200);
  await page.mouse.up();
  await expect(image.locator('[data-today-image-width]')).toHaveCount(0);
  expect(await widthOf(image)).toBe(start - 200);
  // Aspect locked.
  const box = (await image.boundingBox())!;
  expect(Math.abs(box.width / box.height - ratio)).toBeLessThan(0.02);

  // The left handle widens by the opposite travel: the left edge stays put.
  const left = box.x;
  await dragBy(page, image.locator('[data-today-image-handle="left"]'), 40);
  await page.mouse.up();
  expect(await widthOf(image)).toBe(start - 240);
  expect((await image.boundingBox())!.x).toBe(left);

  // Each drag is one undo step, however many moves it took.
  await row.getByText('Latency chart').click();
  await page.keyboard.press('ControlOrMeta+Z');
  await expect.poll(() => widthOf(image)).toBe(start - 200);
  await page.keyboard.press('ControlOrMeta+Z');
  await expect.poll(() => widthOf(image)).toBe(start);
});

test('Esc cancels an image drag, and widths clamp to the column and to 64 px', async ({ page }) => {
  const { image } = await openImage(page, 'Latency chart');
  const column = await widthOf(image);
  await image.hover();
  const right = image.locator('[data-today-image-handle="right"]');
  await dragBy(page, right, -300);
  expect(await widthOf(image)).toBe(column - 300);
  await page.keyboard.press('Escape');
  await page.mouse.up();
  expect(await widthOf(image)).toBe(column);

  // Never wider than the column...
  await dragBy(page, right, 400);
  await expect(image.locator('[data-today-image-width]')).toHaveText(`${column} px`);
  await page.mouse.up();
  expect(await widthOf(image)).toBe(column);
  // ...nor narrower than 64 px, even dragged far past the left edge.
  await image.hover();
  await dragBy(page, right, -2000);
  await page.mouse.up();
  expect(await widthOf(image)).toBe(64);
});

test('a resize handle steps 16 px with the arrow keys, and a double click resets the width', async ({
  page,
}) => {
  const { row, image } = await openImage(page, 'Settings screenshot');
  expect(await widthOf(image)).toBe(320);
  const handle = image.locator('[data-today-image-handle="right"]');
  await handle.focus();
  // A held key repeats its steps and writes once, when released.
  await page.keyboard.down('ArrowLeft');
  await page.keyboard.down('ArrowLeft');
  await expect(handle).toHaveAttribute('aria-valuenow', '288');
  expect(await widthOf(image)).toBe(288);
  await page.keyboard.up('ArrowLeft');
  await page.keyboard.press('ArrowRight');
  await expect(handle).toHaveAttribute('aria-valuenow', '304');
  await row.getByText('Settings screenshot').click();
  await page.keyboard.press('ControlOrMeta+Z');
  await expect.poll(() => widthOf(image)).toBe(288);
  await page.keyboard.press('ControlOrMeta+Z');
  await expect.poll(() => widthOf(image)).toBe(320);

  await image.hover();
  await handle.dblclick();
  await expect.poll(() => widthOf(image)).toBeGreaterThan(320);
});

test('an image file dropped over a row at real coordinates lands under that row', async ({
  page,
}) => {
  await page.goto(IMAGES);
  const rows = page.locator('[data-today-date] [data-today-node]');
  const target = rows.filter({ hasText: 'Screens from the review' }).first();
  await target.waitFor();
  await page.locator('[data-today-image] img:not([data-today-image-thumbhash])').first().waitFor();
  const before = await page.locator('[data-today-image]').count();
  const box = (await target.boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  // The whole OS drag sequence on whatever element really sits under the pointer,
  // carrying a decodable PNG made by the page itself.
  const landed = await page.evaluate(
    async ({ x, y }) => {
      const canvas = document.createElement('canvas');
      canvas.width = 120;
      canvas.height = 80;
      const context = canvas.getContext('2d')!;
      context.fillStyle = '#3a7bd5';
      context.fillRect(0, 0, 120, 80);
      const blob = await new Promise<Blob>((resolve) =>
        canvas.toBlob((b) => resolve(b!), 'image/png')
      );
      const transfer = new DataTransfer();
      transfer.items.add(new File([blob], 'dropped.png', { type: 'image/png' }));
      const hit = document.elementFromPoint(x, y)!;
      const init = {
        bubbles: true,
        cancelable: true,
        clientX: x,
        clientY: y,
        dataTransfer: transfer,
      };
      hit.dispatchEvent(new DragEvent('dragenter', init));
      const over = new DragEvent('dragover', init);
      hit.dispatchEvent(over);
      const drop = new DragEvent('drop', init);
      hit.dispatchEvent(drop);
      return { accepted: over.defaultPrevented, handled: drop.defaultPrevented };
    },
    { x, y }
  );
  expect(landed).toEqual({ accepted: true, handled: true });
  await expect(page.locator('[data-today-image]')).toHaveCount(before + 1);
  // The new image node directly follows the row it was dropped on.
  const order = await rows.evaluateAll((elements) =>
    elements.map((element) => ({
      text: element.textContent ?? '',
      image: element.querySelector('[data-today-image]') !== null,
    }))
  );
  const at = order.findIndex((row) => row.text.includes('Screens from the review'));
  expect(order[at + 1]?.image).toBe(true);
  expect(order[at + 1]?.text).not.toContain('Latency chart');
  await expect(
    rows.nth(at + 1).locator('[data-today-image] img:not([data-today-image-thumbhash])')
  ).toBeVisible();
});

const toolbarOf = (image: ReturnType<Page['locator']>) =>
  image.locator('[data-today-image-toolbar]');
const opacityOf = (locator: ReturnType<Page['locator']>) =>
  locator.evaluate((element) => Number(getComputedStyle(element).opacity));
/** The PNG a page canvas makes, as bytes for a file chooser. */
async function pagePng(page: Page, width: number, height: number) {
  const base64 = await page.evaluate(
    ({ width, height }) => {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext('2d')!;
      context.fillStyle = '#d55a3a';
      context.fillRect(0, 0, width, height);
      return canvas.toDataURL('image/png').split(',')[1]!;
    },
    { width, height }
  );
  return Buffer.from(base64, 'base64');
}

test("an image's toolbar shows on hover at its top-right without moving anything", async ({
  page,
}) => {
  const { row, image } = await openImage(page, 'Latency chart');
  const toolbar = toolbarOf(image);
  const next = page.locator('[data-today-date] [data-today-node]').filter({
    hasText: 'Settings screenshot',
  });
  await page.mouse.move(5, 5);
  await expect.poll(() => opacityOf(toolbar)).toBe(0);
  const before = { image: await image.boundingBox(), row: await row.boundingBox() };
  const nextTop = (await next.boundingBox())!.y;
  await image.hover();
  await expect.poll(() => opacityOf(toolbar)).toBe(1);
  expect(await image.boundingBox()).toEqual(before.image);
  expect(await row.boundingBox()).toEqual(before.row);
  expect((await next.boundingBox())!.y).toBe(nextTop);
  // Top-right, inside the picture and clear of the right resize bar.
  const bar = (await toolbar.boundingBox())!;
  const handle = (await image.locator('[data-today-image-handle="right"]').boundingBox())!;
  const box = before.image!;
  expect(bar.y - box.y).toBeLessThan(16);
  expect(bar.x + bar.width).toBeLessThanOrEqual(handle.x);
  expect(bar.x).toBeGreaterThan(box.x + box.width / 2);
  await expect(toolbar.getByRole('button')).toHaveCount(4);
});

test('alt text is edited from the toolbar as one undo step, and names the download', async ({
  page,
}) => {
  const { row, image } = await openImage(page, 'Latency chart');
  const picture = image.locator('img:not([data-today-image-thumbhash])');
  await image.hover();
  await toolbarOf(image).getByRole('button', { name: 'Alt text' }).click();
  const field = page.getByRole('textbox', { name: 'Alt text' });
  await field.pressSequentially('Latency p95 / week');
  await field.press('Enter');
  await expect(field).toHaveCount(0);
  await expect(picture).toHaveAttribute('alt', 'Latency p95 / week');

  // Download hands over the stored bytes, named after the alt text.
  const original = await picture.evaluate(async (element: HTMLImageElement) =>
    Array.from(new Uint8Array(await (await fetch(element.src)).arrayBuffer()))
  );
  await image.hover();
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    toolbarOf(image).getByRole('button', { name: 'Download' }).click(),
  ]);
  expect(download.suggestedFilename()).toBe('Latency p95 week.png');
  const { readFile } = await import('node:fs/promises');
  const saved = await readFile((await download.path())!);
  expect(Array.from(saved)).toEqual(original);

  // However many characters were typed, one undo puts the old alt back.
  await row.getByText('Latency chart').click();
  await page.keyboard.press('ControlOrMeta+Z');
  await expect(picture).toHaveAttribute('alt', '');
});

test('Esc in the alt field closes it without writing', async ({ page }) => {
  const { image } = await openImage(page, 'Latency chart');
  await image.hover();
  await toolbarOf(image).getByRole('button', { name: 'Alt text' }).click();
  const field = page.getByRole('textbox', { name: 'Alt text' });
  await field.fill('discarded');
  await field.press('Escape');
  await expect(field).toHaveCount(0);
  await expect(image.locator('img:not([data-today-image-thumbhash])')).toHaveAttribute('alt', '');
});

test('replacing an image keeps its node and is one undo step', async ({ page }) => {
  const { row, image } = await openImage(page, 'Settings screenshot');
  const nodeId = await row.getAttribute('data-today-node');
  const oldAsset = await image.getAttribute('data-today-image');
  const png = await pagePng(page, 300, 700);
  await image.hover();
  await toolbarOf(image).getByRole('button', { name: 'More image actions' }).click();
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.getByRole('menuitem', { name: 'Replace image…' }).click(),
  ]);
  await chooser.setFiles({ name: 'new.png', mimeType: 'image/png', buffer: png });
  const replaced = page.locator(`[data-today-node="${nodeId}"] [data-today-image]`);
  await expect.poll(() => replaced.getAttribute('data-today-image')).not.toBe(oldAsset);
  await expect(replaced.locator('img:not([data-today-image-thumbhash])')).toBeVisible();
  // Same node, same text; the 320 px width stays because the aspect ratio is close.
  await expect(page.locator(`[data-today-node="${nodeId}"]`)).toContainText('Settings screenshot');
  expect(await widthOf(replaced)).toBe(320);

  await page.locator(`[data-today-node="${nodeId}"]`).getByText('Settings screenshot').click();
  await page.keyboard.press('ControlOrMeta+Z');
  await expect
    .poll(() =>
      page
        .locator(`[data-today-node="${nodeId}"] [data-today-image]`)
        .getAttribute('data-today-image')
    )
    .toBe(oldAsset);
});

test('the toolbar menu resets the width and removes the image', async ({ page }) => {
  const { row, image } = await openImage(page, 'Settings screenshot');
  expect(await widthOf(image)).toBe(320);
  await image.hover();
  await toolbarOf(image).getByRole('button', { name: 'More image actions' }).click();
  await page.getByRole('menuitem', { name: 'Reset width' }).click();
  await expect.poll(() => widthOf(image)).toBeGreaterThan(320);

  await image.hover();
  await toolbarOf(image).getByRole('button', { name: 'More image actions' }).click();
  await page.getByRole('menuitem', { name: 'Remove image' }).click();
  await expect(row.locator('[data-today-image]')).toHaveCount(0);
  await expect(row).toContainText('Settings screenshot');
});
