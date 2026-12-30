import { expect, type Page } from '../../../e2e/node_modules/@playwright/test'

const wait = { timeout: 15000 }

/**
 * Verifies the S3 read-only session relations panel on an already-selected session.
 * Asserts upstream lineage summary, children list/empty/pagination (including stale
 * cursor recovery without splicing mixed revisions), lazy `delegations` tab loading,
 * refresh, and focus return.
 */
export async function verifyNextRelations(page: Page): Promise<void> {
  const more = page.getByTestId('next-tool-more')
  const dialog = page.getByTestId('next-workspace-tool')
  await more.click()
  await page.getByTestId('next-tool-relations').click()
  await expect(dialog).toHaveAttribute('data-tool', 'relations', wait)
  const panel = dialog.getByTestId('next-relations-panel')
  await expect(panel).toBeVisible(wait)
  await expect.poll(() => panel.evaluate((el) => el.contains(document.activeElement))).toBe(true)

  await expect(panel.getByTestId('next-relations-summary')).toBeVisible(wait)
  await expect(panel.getByTestId('next-relations-ancestors')).toBeVisible(wait)
  await expect(panel.getByTestId('next-relations-children')).toBeVisible(wait)

  const childrenList = panel.getByTestId('next-relations-children-list')
  const childrenEmpty = panel.getByTestId('next-relations-children-empty')
  const childrenUnavailable = panel.getByTestId('next-relations-children-unavailable')
  await expect(childrenList.or(childrenEmpty).or(childrenUnavailable)).toBeVisible(wait)

  if (await childrenUnavailable.isVisible()) {
    await expect(childrenUnavailable).toContainText(/no reverse index|暂无反向子会话索引/i)
  } else if (await childrenList.isVisible()) {
    const moreBtn = panel.getByTestId('next-relations-children-more')
    if (await moreBtn.isVisible()) {
      const beforeCount = await panel.getByTestId('next-relations-child-row').count()
      await moreBtn.click()
      const staleCard = panel.getByTestId('next-relations-children-stale')
      await expect
        .poll(async () => {
          if (await staleCard.isVisible()) return 'stale'
          return (await panel.getByTestId('next-relations-child-row').count()) > beforeCount
            ? 'loaded'
            : 'pending'
        }, wait)
        .not.toBe('pending')
      if (await staleCard.isVisible()) {
        await panel.getByTestId('next-relations-children-reload').click()
        await expect(staleCard).toBeHidden(wait)
      }
    }
  }

  // Lazy-load delegations tab and accept list, honest empty state, or structured error.
  await panel.getByTestId('next-relations-tab-delegations').click()
  const delList = panel.getByTestId('next-relations-delegations-list')
  const delEmpty = panel.getByTestId('next-relations-delegations-empty')
  const delError = panel.getByTestId('next-relations-delegations-error')
  await expect(delList.or(delEmpty).or(delError)).toBeVisible(wait)

  // Refresh lineage tab and verify no unexpected error banner.
  await panel.getByTestId('next-relations-tab-lineage').click()
  await panel.getByTestId('next-relations-refresh').click()
  await expect(panel.getByTestId('next-relations-summary')).toBeVisible(wait)
  await expect(panel.getByTestId('next-relations-notice')).toHaveCount(0)

  await panel.getByTestId('next-relations-close').click()
  await expect(dialog).toHaveCount(0)
  await expect.poll(() => more.evaluate((el) => document.activeElement === el)).toBe(true)
}
