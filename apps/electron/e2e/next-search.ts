import { expect, type Page } from '../../../e2e/node_modules/@playwright/test'

const wait = { timeout: 15000 }

/**
 * Verifies bounded in-session search on a window with `LARGE_SESSION_ID` (`next-large`)
 * already selected (`history-0000` .. `history-0999`).
 */
export async function verifyNextSearch(first: Page) {
  const composer = first.getByTestId('next-input')
  const originalDraft = await composer.inputValue()

  const openSearch = async () => {
    const dialog = first.getByTestId('next-workspace-tool')
    await first.getByTestId('next-tool-more').click()
    await first.getByTestId('next-tool-search').click()
    await expect(dialog).toHaveAttribute('data-tool', 'search', wait)
    const panel = dialog.getByTestId('next-search-panel')
    await expect(panel).toBeVisible(wait)
    return { dialog, panel }
  }

  // 1. Search for the oldest seeded entry (`history-0000`), advancing through bounded windows.
  const { dialog, panel } = await openSearch()
  await panel.getByTestId('next-search-input').fill('history-0000')
  await panel.getByTestId('next-search-submit').click()
  const hit = panel.getByTestId('next-search-hit').filter({ hasText: 'history-0000' }).first()
  const more = panel.getByTestId('next-search-more')
  for (let step = 0; step < 30; step += 1) {
    if ((await hit.count()) > 0) break
    await expect(panel.getByTestId('next-search-submit')).toBeEnabled(wait)
    if ((await hit.count()) > 0) break
    await expect(more).toBeVisible(wait)
    await more.click()
  }
  await expect(hit).toBeVisible(wait)
  await expect(hit.locator('mark')).toHaveText(/history-0000/i)

  // Clicking a hit closes the search panel and jumps history to the target message.
  await hit.click()
  await expect(dialog).toHaveCount(0, wait)
  await expect(
    first.getByTestId('next-history').getByText('history-0000', { exact: false }).first()
  ).toBeVisible(wait)

  // 2. Non-existent marker shows explicit empty state without fabricating hits.
  const second = await openSearch()
  const missingQuery = 'no-such-next-search-marker-999999'
  await second.panel.getByTestId('next-search-input').fill(missingQuery)
  await second.panel.getByTestId('next-search-submit').click()
  for (let step = 0; step < 30; step += 1) {
    await expect(second.panel.getByTestId('next-search-submit')).toBeEnabled(wait)
    if ((await second.panel.getByTestId('next-search-empty').count()) > 0) break
    const moreBtn = second.panel.getByTestId('next-search-more')
    if ((await moreBtn.count()) === 0) break
    await moreBtn.click()
  }
  await expect(second.panel.getByTestId('next-search-empty')).toBeVisible(wait)
  await expect(second.panel.getByTestId('next-search-hit')).toHaveCount(0)

  // 3. Closing preserves the composer draft untouched.
  await second.dialog.getByTestId('next-search-close').click()
  await expect(second.dialog).toHaveCount(0, wait)
  await expect(composer).toHaveValue(originalDraft)
}
