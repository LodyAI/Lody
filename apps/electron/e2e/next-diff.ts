import { expect, type Page } from '../../../e2e/node_modules/@playwright/test'

const wait = { timeout: 15000 }

/**
 * Verifies the Desktop Next V3 Diff panel on a window that has already selected
 * `LARGE_SESSION_ID`. Accepts either real diff entries (opening the first file
 * detail) or an explicit honest empty/unavailable state when no Git diff or
 * recorded turn diff fixture is seeded.
 */
export async function verifyNextDiff(first: Page) {
  const composer = first.getByTestId('next-input')
  const original = await composer.inputValue()
  const dialog = first.getByTestId('next-workspace-tool')
  const trigger = first.getByTestId('next-tool-diff')

  if (!(await trigger.isVisible())) {
    await first.getByTestId('next-tool-more').click()
  }
  await trigger.click()
  await expect(dialog).toHaveAttribute('data-tool', 'diff', wait)

  const panel = dialog.getByTestId('next-diff-panel')
  await expect(panel).toBeVisible(wait)
  await expect.poll(() => panel.evaluate((el) => el.contains(document.activeElement))).toBe(true)

  const entries = panel.getByTestId('next-diff-entry')
  const empty = panel.getByTestId('next-diff-empty')
  const notice = panel.getByTestId('next-diff-notice')
  await expect
    .poll(
      async () =>
        (await entries.count()) > 0 || (await empty.isVisible()) || (await notice.isVisible()),
      wait
    )
    .toBe(true)

  if ((await entries.count()) > 0) {
    const firstEntry = entries.first()
    if (await firstEntry.isEnabled()) {
      await firstEntry.click()
      await expect(panel.getByTestId('next-diff-detail')).toBeVisible(wait)
    }
  } else if (await empty.isVisible()) {
    await expect(empty).not.toBeEmpty()
  } else {
    await expect(notice).toBeVisible()
  }

  // Empty turn ID must fail locally without fabricating diff entries.
  await panel.getByTestId('next-diff-source').selectOption('turn')
  await panel.getByTestId('next-diff-turn-input').fill('   ')
  await panel.getByTestId('next-diff-load-turn').click()
  await expect(notice).toBeVisible(wait)

  await panel.getByTestId('next-diff-close').click()
  await expect(dialog).toHaveCount(0)
  await expect(composer).toHaveValue(original)
}
