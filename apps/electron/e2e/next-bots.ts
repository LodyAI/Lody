import { expect, type Page } from '../../../e2e/node_modules/@playwright/test'

const wait = { timeout: 15000 }

/**
 * Verifies the read-only Desktop Next Bots panel against real `nextBots` IPC:
 * handles empty, populated, or unauthorized/error states honestly, exercises
 * kind filters and refresh, and confirms owner-only fields never leak to peer rows.
 */
export async function verifyNextBots(page: Page): Promise<void> {
  const composer = page.getByTestId('next-input')
  const originalDraft = await composer.inputValue()

  const more = page.getByTestId('next-tool-more')
  const dialog = page.getByTestId('next-workspace-tool')
  await more.click()
  await page.getByTestId('next-tool-bots').click()
  await expect(dialog).toHaveAttribute('data-tool', 'bots', wait)

  const panel = dialog.getByTestId('next-bots-panel')
  await expect(panel).toBeVisible(wait)
  await expect.poll(() => panel.evaluate((el) => el.contains(document.activeElement))).toBe(true)

  const items = panel.getByTestId('next-bot-item')
  const empty = panel.getByTestId('next-bots-empty')
  const notice = panel.getByTestId('next-bots-notice')
  const settle = async () => {
    await expect
      .poll(
        async () =>
          (await items.count()) > 0 || (await empty.isVisible()) || (await notice.isVisible()),
        wait
      )
      .toBe(true)
  }

  await settle()

  const initialCount = await items.count()
  if (initialCount > 0) {
    const firstItem = items.first()
    const isOwner = (await firstItem.getAttribute('data-owner')) === 'true'
    const botId = await firstItem.getAttribute('data-bot-id')
    await firstItem.getByTestId('next-bot-status-btn').click()
    const detail = panel.getByTestId('next-bot-detail')
    await expect(detail).toBeVisible(wait)
    if (botId) await expect(detail).toHaveAttribute('data-bot-id', botId)
    if (!isOwner) {
      await expect(firstItem.getByTestId('next-bot-pending-decision')).toHaveCount(0)
    }
    await panel.getByTestId('next-bot-detail-close').click()
    await expect(detail).toHaveCount(0)
  } else if (await empty.isVisible()) {
    await expect(empty).not.toBeEmpty()
  } else {
    await expect(notice).toBeVisible()
  }

  // Filter switches stay read-only and settle cleanly without crashing.
  for (const kind of ['primary', 'specialist', 'all'] as const) {
    await panel.getByTestId(`next-bots-filter-${kind}`).click()
    await settle()
  }

  await panel.getByTestId('next-bots-refresh').click()
  await settle()

  await panel.getByTestId('next-bots-close').click()
  await expect(dialog).toHaveCount(0, wait)
  await expect.poll(() => more.evaluate((el) => document.activeElement === el)).toBe(true)
  await expect(composer).toHaveValue(originalDraft)
}
