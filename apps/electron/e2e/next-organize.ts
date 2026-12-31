import { expect, type Page } from '../../../e2e/node_modules/@playwright/test'

const wait = { timeout: 15000 }

/**
 * Verifies the Desktop Next `organize` tool panel on a window that has already
 * selected `LARGE_SESSION_ID`.
 *
 * Fixture note: if `LARGE_SESSION_ID` has no `parentSessionId`,
 * `parentConversationId`, or `openedBySessionId` links seeded, the related
 * section legitimately asserts its empty state; seed child tabs or
 * sub-conversations referencing `LARGE_SESSION_ID` to exercise populated rows.
 */
export async function verifyNextOrganize(first: Page) {
  const composer = first.getByTestId('next-input')
  const originalDraft = await composer.inputValue()
  const largeRow = first.locator('[data-testid="next-session"][data-session-id="next-large"]')
  const more = first.getByTestId('next-tool-more')
  const dialog = first.getByTestId('next-workspace-tool')

  await more.click()
  await first.getByTestId('next-tool-organize').click()
  await expect(dialog).toHaveAttribute('data-tool', 'organize', wait)
  const panel = dialog.getByTestId('next-organize-panel')
  await expect(panel).toBeVisible(wait)
  await expect.poll(() => panel.evaluate((el) => el.contains(document.activeElement))).toBe(true)

  // Related section must settle into either populated rows or an honest empty state.
  const relatedList = panel.getByTestId('next-organize-related-list')
  const relatedEmpty = panel.getByTestId('next-organize-related-empty')
  await expect(relatedList.or(relatedEmpty)).toBeVisible(wait)

  // The `--find` fixture seeds `next-large` as quiet (`unreadMessageAt: null`).
  await expect(largeRow).toHaveAttribute('data-unread', 'false', wait)

  // Single-session markRead succeeds on the owned root conversation and stays read.
  const notice = panel.getByTestId('next-organize-notice')
  await panel.getByTestId('next-organize-mark-read').click()
  await expect(notice).toHaveAttribute('data-tone', 'ok', wait)
  await expect(largeRow).toHaveAttribute('data-unread', 'false', wait)

  // Clear the previous notice via refresh, then verify quiet markUnread lifts the
  // unread watermark atomically and flips the sidebar row to unread.
  await panel.getByTestId('next-organize-refresh').click()
  await expect(notice).toHaveCount(0, wait)
  await panel.getByTestId('next-organize-mark-unread').click()
  await expect(notice).toHaveAttribute('data-tone', 'ok', wait)
  await expect(largeRow).toHaveAttribute('data-unread', 'true', wait)

  // Batch bounds reject >20 IDs before sending.
  const batchIds = panel.getByTestId('next-organize-batch-ids')
  const overLimit = Array.from({ length: 21 }, (_, i) => `over-limit-${i}`).join('\n')
  await batchIds.fill(overLimit)
  await panel.getByTestId('next-organize-batch-run').click()
  await expect(notice).toHaveAttribute('data-tone', 'error', wait)
  await expect(notice).toContainText('20')

  // Unsaved batch draft survives refreshing related conversations.
  const missingId = 'missing-organize-e2e-id'
  await batchIds.fill(missingId)
  await panel.getByTestId('next-organize-refresh').click()
  await expect(panel.getByTestId('next-organize-refresh')).toBeEnabled(wait)
  await expect(batchIds).toHaveValue(missingId)

  // Mixed batch isolates healthy current session from unauthorized/missing ID.
  await panel.getByTestId('next-organize-batch-add-current').click()
  await expect(panel.getByTestId('next-organize-batch-count')).toHaveText('2/20')
  await panel.getByTestId('next-organize-batch-op').selectOption('markRead')
  await panel.getByTestId('next-organize-batch-run').click()

  const summary = panel.getByTestId('next-organize-batch-summary')
  await expect(summary).toHaveAttribute('data-total', '2', wait)
  await expect(summary).toHaveAttribute('data-succeeded', '1')
  await expect(summary).toHaveAttribute('data-failed', '1')

  const missingRow = panel.getByTestId('next-organize-batch-row').filter({ hasText: missingId })
  await expect(missingRow).toHaveAttribute('data-ok', 'false')
  await expect(missingRow).toHaveAttribute('data-error', 'unauthorized')
  await expect(largeRow).toHaveAttribute('data-unread', 'false', wait)

  // Keeping failed items only preserves the retryable target without losing input.
  await panel.getByTestId('next-organize-batch-keep-failed').click()
  await expect(batchIds).toHaveValue(missingId)

  // Selecting visible sidebar candidates by checkbox runs a real batch without pasting IDs.
  await batchIds.fill('')
  await expect(panel.getByTestId('next-organize-candidates')).toBeVisible(wait)
  const currentCandidate = panel.locator(
    '[data-testid="next-organize-candidate"][data-session-id="next-large"]'
  )
  const secondCandidate = panel
    .locator(
      '[data-testid="next-organize-candidate"][data-session-id]:not([data-session-id="next-large"])'
    )
    .first()
  await expect(currentCandidate).toBeVisible(wait)
  await expect(secondCandidate).toBeVisible(wait)
  const secondId = await secondCandidate.getAttribute('data-session-id')
  expect(secondId && secondId !== 'next-large').toBe(true)
  const secondRow = first.locator(`[data-testid="next-session"][data-session-id="${secondId}"]`)
  await expect(secondRow).toBeVisible(wait)

  const currentCheckbox = currentCandidate.getByRole('checkbox')
  const secondCheckbox = secondCandidate.getByRole('checkbox')
  await expect(currentCheckbox).not.toBeChecked()
  await expect(secondCheckbox).not.toBeChecked()
  await currentCheckbox.check()
  await secondCheckbox.check()
  await expect(currentCheckbox).toBeChecked()
  await expect(secondCheckbox).toBeChecked()
  await expect(panel.getByTestId('next-organize-batch-count')).toHaveText('2/20')

  await panel.getByTestId('next-organize-batch-op').selectOption('markUnread')
  await panel.getByTestId('next-organize-batch-run').click()
  await expect(summary).toHaveAttribute('data-total', '2', wait)
  await expect(summary).toHaveAttribute('data-succeeded', '2')
  await expect(summary).toHaveAttribute('data-failed', '0')
  await expect(largeRow).toHaveAttribute('data-unread', 'true', wait)
  await expect(secondRow).toHaveAttribute('data-unread', 'true', wait)

  await panel.getByTestId('next-organize-batch-op').selectOption('markRead')
  await panel.getByTestId('next-organize-batch-run').click()
  await expect(summary).toHaveAttribute('data-total', '2', wait)
  await expect(summary).toHaveAttribute('data-succeeded', '2')
  await expect(summary).toHaveAttribute('data-failed', '0')
  await expect(largeRow).toHaveAttribute('data-unread', 'false', wait)
  await expect(secondRow).toHaveAttribute('data-unread', 'false', wait)

  // Close restores focus to the more-tools button and leaves the composer untouched.
  await dialog.getByTestId('next-organize-close').click()
  await expect(dialog).toHaveCount(0)
  await expect.poll(() => more.evaluate((el) => document.activeElement === el)).toBe(true)
  await expect(composer).toHaveValue(originalDraft)

  // Verify auto-read against the real `seenTail` Rust path without timers, spies,
  // or synthetic focus events (unit tests cover the debounce timer itself).
  const latestBtn = first.getByTestId('next-latest')
  const historyScroller = first.getByTestId('next-history')
  const lastMsg = first.getByTestId('next-message').last()
  const partialBadge = first.getByTestId('next-history-partial')

  const ensureTailInForeground = async () => {
    await first.bringToFront()
    if (await latestBtn.isEnabled()) {
      await latestBtn.click()
    }
    await expect(partialBadge).toHaveCount(0, wait)
    await expect(lastMsg).toBeVisible(wait)
    await lastMsg.scrollIntoViewIfNeeded()
    await expect
      .poll(
        () =>
          first.evaluate(() => ({
            visibility: document.visibilityState,
            focused: document.hasFocus()
          })),
        wait
      )
      .toEqual({ visibility: 'visible', focused: true })
  }

  const cycleTailVisibility = async () => {
    const scrolledAway = await historyScroller.evaluate((el) => {
      const bottom = el.scrollHeight - el.clientHeight
      const maxUp = bottom - 80
      if (maxUp <= 0) return false
      el.scrollTop = maxUp >= 160 ? Math.max(160, bottom - 240) : maxUp
      return true
    })
    expect(scrolledAway).toBe(true)
    await expect(latestBtn).toBeEnabled(wait)
    await historyScroller.evaluate((el) => {
      el.scrollTop = el.scrollHeight
    })
    await expect(latestBtn).toBeDisabled(wait)
    await expect(lastMsg).toBeVisible(wait)
  }

  const markLargeUnreadAndClose = async () => {
    await more.click()
    await first.getByTestId('next-tool-organize').click()
    await expect(dialog).toHaveAttribute('data-tool', 'organize', wait)
    const reopened = dialog.getByTestId('next-organize-panel')
    await expect(reopened).toBeVisible(wait)
    await reopened.getByTestId('next-organize-mark-unread').click()
    await expect(reopened.getByTestId('next-organize-notice')).toHaveAttribute(
      'data-tone',
      'ok',
      wait
    )
    await expect(largeRow).toHaveAttribute('data-unread', 'true', wait)
    await dialog.getByTestId('next-organize-close').click()
    await expect(dialog).toHaveCount(0)
  }

  // 1) Re-open Organize and manually mark `next-large` unread; staying on the session
  // and cycling real foreground tail visibility must keep it unread.
  await markLargeUnreadAndClose()
  await ensureTailInForeground()
  await cycleTailVisibility()
  await expect(largeRow).toHaveAttribute('data-unread', 'true')

  // 2) Switch away and re-select `next-large` so suppression clears; seeing the real
  // tail page in the foreground must auto-mark it read via `seenTail`.
  const otherRow = first
    .locator('[data-testid="next-session"][data-session-id]:not([data-session-id="next-large"])')
    .first()
  const headerTitle = first.locator('h1.nx-header-title')
  await expect(otherRow).toBeVisible(wait)
  await otherRow.click()
  await expect(headerTitle).not.toContainText('Large history', wait)
  await expect(largeRow).toHaveAttribute('data-unread', 'true', wait)
  await largeRow.click()
  await expect(headerTitle).toContainText('Large history', wait)
  await ensureTailInForeground()
  await expect(largeRow).toHaveAttribute('data-unread', 'false', wait)

  // 3) Manually marking unread again while viewing the tail must keep `data-unread="true"`
  // across another real foreground tail visibility cycle.
  await markLargeUnreadAndClose()
  await ensureTailInForeground()
  await cycleTailVisibility()
  await expect(largeRow).toHaveAttribute('data-unread', 'true')

  await expect.poll(() => more.evaluate((el) => document.activeElement === el)).toBe(true)
  await expect(composer).toHaveValue(originalDraft)
}
