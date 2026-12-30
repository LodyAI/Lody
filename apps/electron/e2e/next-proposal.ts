import { expect, type Page } from '../../../e2e/node_modules/@playwright/test'

export interface VerifyNextProposalOptions {
  /** Index among assistant messages (defaults to the last assistant message). */
  messageIndex?: number
  /** Set false to assert a message without an explicit turnId hides the control. */
  expectAvailable?: boolean
}

/**
 * Verifies the read-only plans & proposals viewer mounted inside the existing
 * message detail panel (`MessageBlocks`). Never assumes per-message requests or
 * write actions (`accept` / `dismiss`).
 */
export async function verifyNextProposal(
  page: Page,
  options: VerifyNextProposalOptions = {}
): Promise<void> {
  const assistantMessages = page.locator('[data-testid="next-message"][data-role="assistant"]')
  await expect(assistantMessages.last()).toBeVisible()
  const count = await assistantMessages.count()
  expect(count).toBeGreaterThan(0)
  const index = options.messageIndex ?? count - 1
  const message = assistantMessages.nth(index)
  await expect(message).toBeVisible()

  // Before opening the existing detail view, proposal controls/panels must stay hidden.
  await expect(message.getByTestId('next-proposal-toggle')).toHaveCount(0)
  await expect(message.getByTestId('next-proposal-panel')).toHaveCount(0)

  const detailToggle = message.getByTestId('next-blocks-toggle')
  await expect(detailToggle).toBeVisible()
  await detailToggle.click()
  const detailPanel = message.getByTestId('next-blocks-panel')
  await expect(detailPanel).toBeVisible()

  const propToggle = detailPanel.getByTestId('next-proposal-toggle')
  if (options.expectAvailable === false) {
    await expect(propToggle).toHaveCount(0)
    await detailToggle.click()
    await expect(detailPanel).toHaveCount(0)
    return
  }

  await expect(propToggle).toBeVisible()
  await expect(detailPanel.getByTestId('next-proposal-panel')).toHaveCount(0)
  await propToggle.click()

  const propPanel = detailPanel.getByTestId('next-proposal-panel')
  await expect(propPanel).toBeVisible()
  await expect(propPanel.getByTestId('next-proposal-readonly')).toBeVisible()
  await expect(propPanel.getByTestId('next-proposal-loading')).toHaveCount(0)
  await expect(propPanel.getByTestId('next-proposal-error').allTextContents()).resolves.toEqual([])
  await expect(
    propPanel
      .locator(
        '[data-testid="next-proposal-empty"], [data-testid="next-proposal-plan"], [data-testid="next-proposal-item"]'
      )
      .first()
  ).toBeVisible()

  // Read-only phase: never expose accept/dismiss mutation controls.
  await expect(propPanel.getByTestId('next-proposal-accept')).toHaveCount(0)
  await expect(propPanel.getByTestId('next-proposal-dismiss')).toHaveCount(0)

  await propToggle.click()
  await expect(propPanel).toHaveCount(0)
  await detailToggle.click()
  await expect(detailPanel).toHaveCount(0)
}
