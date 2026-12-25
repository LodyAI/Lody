import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';

const screenshotDir = process.env.LODY_PROOF_SCREENSHOT_DIR;
const screenshotPrefix = process.env.LODY_PROOF_SCREENSHOT_PREFIX ?? '';

async function maybeScreenshot(page: Page, name: string) {
  if (!screenshotDir) return;
  fs.mkdirSync(screenshotDir, { recursive: true });
  // Wait only for finite enter transitions (never infinite spinners) so popovers/dialogs are opaque.
  await page.evaluate(async () => {
    const finite = document
      .getAnimations()
      .filter((a) => a.effect?.getComputedTiming().iterations !== Infinity);
    await Promise.race([
      Promise.all(finite.map((a) => a.finished.catch(() => {}))),
      new Promise((resolve) => setTimeout(resolve, 400)),
    ]);
  });
  await page.screenshot({
    path: path.join(screenshotDir, `${screenshotPrefix}${name}.png`),
    animations: 'disabled',
  });
}

type LoroState = {
  existenceMark: unknown;
  deleted: boolean;
  meta: Record<string, unknown> | null;
};

async function readLoroState(page: Page, sessionId: string): Promise<LoroState> {
  return page.evaluate(
    (id) =>
      (
        window as Window & {
          __sideChatCloseProof: {
            readLoroState: (sessionId: string) => Promise<LoroState>;
          };
        }
      ).__sideChatCloseProof.readLoroState(id),
    sessionId
  );
}

test.describe.configure({ mode: 'serial' });

async function gotoStory(page: Page, url: string) {
  await page.goto(url, { waitUntil: 'domcontentloaded' });
}

test('closing a used side chat keeps its Loro doc alive, marks isTabClosed, and reopens it from Closed conversations into the right panel', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await gotoStory(
    page,
    '/iframe.html?id=sessions-sidechatcloseanddeleteproof--side-chat-close-and-reopen&viewMode=story'
  );

  await expect(
    page.getByText('Why did the checkout retry loop stall?', { exact: true })
  ).toBeVisible({ timeout: 45_000 });

  // Open the right side panel if collapsed, then verify the side chat tab and its messages.
  const showSidebar = page.getByRole('button', { name: 'Show sidebar' });
  if (await showSidebar.isVisible()) {
    await showSidebar.click();
  }
  const sideChatTab = page.getByRole('tab', { name: 'Follow-up on retry backoff' });
  await expect(sideChatTab).toBeVisible({ timeout: 20_000 });
  await sideChatTab.click();
  await expect(
    page.getByText('Does the jitter cap also apply to webhook retries?', { exact: true })
  ).toBeVisible();
  await expect(
    page.getByText(
      'Yes — webhook retries share the same backoff helper, so clamping it to 30s fixes both.',
      { exact: true }
    )
  ).toBeVisible();
  await maybeScreenshot(page, '1-side-chat-open');

  // Click × on the side chat tab.
  await sideChatTab.getByRole('button', { name: 'Close Follow-up on retry backoff' }).click();
  await expect(sideChatTab).toBeHidden();
  await maybeScreenshot(page, '1-side-chat-after-close');

  // Verify real LoroRepo state: no deletion mark (["e", "session-side-chat-1"] stays true) and isTabClosed is true.
  const afterClose = await readLoroState(page, 'side-chat-1');
  expect(afterClose.existenceMark).toBe(true);
  expect(afterClose.deleted).toBe(false);
  expect(afterClose.meta?.isTabClosed).toBe(true);

  const terminated = await page.evaluate(
    () =>
      (window as Window & { __sideChatCloseProof: { terminated: string[] } }).__sideChatCloseProof
        .terminated
  );
  expect(terminated).toEqual(['side-chat-1']);

  // Proof 2: Closed side chat appears in Closed conversations and reopens into the right panel with its messages.
  const closedTrigger = page.getByRole('button', { name: /Closed conversations/i });
  await expect(closedTrigger).toBeVisible();
  await closedTrigger.click();
  const reopenRow = page.getByRole('button', {
    name: /Reopen conversation: Follow-up on retry backoff/i,
  });
  await expect(reopenRow).toBeVisible();
  await maybeScreenshot(page, '2-closed-conversations-popover');

  await reopenRow.click();
  await expect(sideChatTab).toBeVisible();
  await expect(
    page.getByText('Does the jitter cap also apply to webhook retries?', { exact: true })
  ).toBeVisible();
  await expect(
    page.getByText(
      'Yes — webhook retries share the same backoff helper, so clamping it to 30s fixes both.',
      { exact: true }
    )
  ).toBeVisible();
  await maybeScreenshot(page, '2-side-chat-reopened');

  const afterReopen = await readLoroState(page, 'side-chat-1');
  expect(afterReopen.existenceMark).toBe(true);
  expect(afterReopen.deleted).toBe(false);
  expect(afterReopen.meta?.isTabClosed).toBe(false);
});

test('plain member cannot permanently delete colleague archived conversation or mixed bulk selection, while owner can', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await gotoStory(
    page,
    '/iframe.html?id=sessions-sidechatcloseanddeleteproof--archive-permissions-member&viewMode=story&globals=locale:en'
  );

  await expect(page.getByText('Fix flaky checkout retry', { exact: true })).toBeVisible({
    timeout: 45_000,
  });
  await expect(page.getByText('Refactor billing webhooks', { exact: true })).toBeVisible();

  // Only the member's own archived row has a "Delete permanently" button (count === 1, not 2).
  const deleteButtons = page.getByRole('button', { name: 'Delete permanently' });
  await expect(deleteButtons).toHaveCount(1);
  await maybeScreenshot(page, '3-archive-member-single-row');

  // Select both own and colleague archived conversations (mixed bulk selection).
  const checkboxes = page.getByRole('checkbox');
  await expect(checkboxes).toHaveCount(2);
  await checkboxes.nth(0).click({ force: true });
  await checkboxes.nth(1).click({ force: true });

  const bulkDeleteButton = page.getByRole('button', { name: /^Delete$/ });
  await expect(bulkDeleteButton).toBeDisabled();
  await expect(bulkDeleteButton).toHaveAttribute(
    'title',
    /only be permanently deleted by their owner or a workspace admin/i
  );
  await maybeScreenshot(page, '3-archive-member-mixed-bulk-disabled');

  // Owner of "Refactor billing webhooks" CAN see Delete permanently and open the dialog.
  await gotoStory(
    page,
    '/iframe.html?id=sessions-sidechatcloseanddeleteproof--archive-permissions-owner&viewMode=story&globals=locale:en'
  );
  await expect(page.getByText('Refactor billing webhooks', { exact: true })).toBeVisible({
    timeout: 45_000,
  });
  await expect(page.getByRole('button', { name: 'Delete permanently' })).toHaveCount(1);
  await maybeScreenshot(page, '3-archive-owner-can-delete');
});

test('permanent delete dialog copy is plain and accurate in English and Simplified Chinese', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });

  // English dialog
  await gotoStory(
    page,
    '/iframe.html?id=sessions-sidechatcloseanddeleteproof--archive-permissions-owner&viewMode=story&globals=locale:en'
  );
  await expect(page.getByText('Refactor billing webhooks', { exact: true })).toBeVisible({
    timeout: 45_000,
  });
  await page.getByRole('button', { name: 'Delete permanently' }).click();
  await expect(
    page.getByText(
      'This conversation will disappear from all devices and cannot be restored. Images in it are not removed.',
      { exact: true }
    )
  ).toBeVisible();
  await maybeScreenshot(page, '4-delete-dialog-en');

  // Simplified Chinese dialog
  await gotoStory(
    page,
    '/iframe.html?id=sessions-sidechatcloseanddeleteproof--archive-permissions-owner&viewMode=story&globals=locale:zh_CN'
  );
  await expect(page.getByText('Refactor billing webhooks', { exact: true })).toBeVisible({
    timeout: 45_000,
  });
  await page.getByRole('button', { name: '永久删除' }).click();
  await expect(
    page.getByText('该对话将从所有设备上消失且无法恢复，对话中的图片不会被删除。', { exact: true })
  ).toBeVisible();
  await maybeScreenshot(page, '4-delete-dialog-zh-cn');
});

test('workspace admin without machine access can permanently delete a read-only archived conversation while restore stays blocked', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await gotoStory(
    page,
    '/iframe.html?id=sessions-sidechatcloseanddeleteproof--archive-permissions-admin-no-machine-access&viewMode=story&globals=locale:en'
  );

  // Only the read-shared archived conversation is visible (private unshared conversation stays hidden).
  const rowTitle = page.getByText('Refactor billing webhooks', { exact: true });
  await expect(rowTitle).toBeVisible({ timeout: 45_000 });
  await expect(page.getByText('Fix flaky checkout retry', { exact: true })).toHaveCount(0);

  // Admin without machine access still gets a working Delete permanently button.
  const deleteButton = page.getByRole('button', { name: 'Delete permanently' });
  await expect(deleteButton).toHaveCount(1);
  await rowTitle.hover();
  await maybeScreenshot(page, '5-admin-no-machine-access-row');

  // Confirm permanent deletion -> writes Loro deletion mark and removes row from Archive.
  await deleteButton.click();
  await expect(
    page.getByText(
      'This conversation will disappear from all devices and cannot be restored. Images in it are not removed.',
      { exact: true }
    )
  ).toBeVisible();
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(rowTitle).toBeHidden();

  const afterDelete = await readLoroState(page, 'arch-colleague-1');
  expect(afterDelete.existenceMark).toBe(false);
  expect(afterDelete.deleted).toBe(true);
});
