import { expect, test } from '@playwright/test';

const STORY = '/iframe.html?id=workspace-schedules--detail-modal-existing-chat&viewMode=story';

test('schedule existing-chat picker keeps two-line rows non-overlapping, aligned, and scrollable', async ({
  page,
}) => {
  test.setTimeout(150_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(STORY);

  const trigger = page.getByRole('combobox', { name: 'Choose a chat' });
  await expect(trigger).toBeVisible({ timeout: 120_000 });
  await page.evaluate(() => document.fonts.ready);

  await trigger.click();

  const search = page.getByPlaceholder('Search chats');
  const listbox = page.getByRole('listbox');
  const options = listbox.getByRole('option');
  await expect(search).toBeVisible();
  await expect(options.first()).toBeVisible();

  const metrics = await page.evaluate(() => {
    const triggerEl = document.querySelector<HTMLElement>('button[aria-label="Choose a chat"]')!;
    const listboxEl = document.querySelector<HTMLElement>('[role="listbox"]')!;
    const popupEl =
      listboxEl.closest<HTMLElement>('[role="dialog"], [data-side]') ?? listboxEl.parentElement!;
    const optionEls = [...listboxEl.querySelectorAll<HTMLElement>('[role="option"]')];

    const rows = optionEls.map((el) => {
      const rect = el.getBoundingClientRect();
      const summary = el.querySelector<HTMLElement>('span > span');
      const lines = summary
        ? [...summary.children].map((child) => child.getBoundingClientRect())
        : [];
      return {
        text: el.textContent ?? '',
        top: rect.top,
        bottom: rect.bottom,
        height: rect.height,
        lines: lines.map((r) => ({ top: r.top, bottom: r.bottom, height: r.height })),
      };
    });

    const triggerRect = triggerEl.getBoundingClientRect();
    const popupRect = popupEl.getBoundingClientRect();
    const scrollEl = listboxEl.closest<HTMLElement>('[data-scroll-area-viewport]')!;
    return {
      triggerRect: {
        left: triggerRect.left,
        right: triggerRect.right,
        width: triggerRect.width,
      },
      popupRect: {
        left: popupRect.left,
        right: popupRect.right,
        width: popupRect.width,
      },
      scrollHeight: scrollEl.scrollHeight,
      clientHeight: scrollEl.clientHeight,
      rows,
    };
  });

  // The list must overflow and scroll rather than compressing rows to fit.
  expect(metrics.scrollHeight).toBeGreaterThan(metrics.clientHeight);
  expect(metrics.rows.length).toBeGreaterThan(10);

  // Every two-line row must contain both of its lines inside its box and never overlap the next row.
  for (let i = 0; i < metrics.rows.length; i += 1) {
    const row = metrics.rows[i]!;
    expect(row.lines.length).toBe(2);
    const [title, detail] = row.lines;
    expect(title!.top).toBeGreaterThanOrEqual(row.top + 1);
    expect(detail!.bottom).toBeLessThanOrEqual(row.bottom - 1);
    expect(detail!.top).toBeGreaterThanOrEqual(title!.bottom - 0.5);
    expect(row.height).toBeGreaterThanOrEqual(title!.height + detail!.height + 4);

    if (i + 1 < metrics.rows.length) {
      const next = metrics.rows[i + 1]!;
      expect(next.top).toBeGreaterThanOrEqual(row.bottom - 0.5);
    }
  }

  // Right-aligned property row trigger: popup aligns to its trailing edge and stays compact.
  expect(Math.abs(metrics.popupRect.right - metrics.triggerRect.right)).toBeLessThanOrEqual(4);
  expect(metrics.popupRect.width).toBeLessThanOrEqual(440);

  // Typing filters the list and picking a filtered row updates the trigger.
  await search.fill('Refactor auth');
  await expect(options).toHaveCount(1);
  await options.first().click();
  await expect(trigger).toContainText('Refactor auth module');
});
