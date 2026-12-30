import { expect, type Page } from '../../../e2e/node_modules/@playwright/test'

const wait = { timeout: 15000 }

/**
 * Both windows inspect the same wait persisted by the fixture daemon. Only
 * the first cancellation can commit. Re-read to resolve the stale snapshot.
 */
export async function verifyNextAutomation(page: Page, other: Page, waitId: string): Promise<void> {
  const composer = page.getByTestId('next-input')
  const originalDraft = await composer.inputValue()

  const more = page.getByTestId('next-tool-more')
  const dialog = page.getByTestId('next-workspace-tool')
  await more.click()
  await page.getByTestId('next-tool-automation').click()
  await expect(dialog).toHaveAttribute('data-tool', 'automation', wait)
  const panel = dialog.getByTestId('next-automation-panel')
  await expect(panel).toBeVisible(wait)
  await expect.poll(() => panel.evaluate((el) => el.contains(document.activeElement))).toBe(true)

  // Activities section loads cleanly (either rows or empty state).
  const activities = panel.getByTestId('next-automation-activities')
  await expect(activities).toBeVisible(wait)
  await expect
    .poll(
      async () =>
        (await activities.getByTestId('next-automation-activity').count()) > 0 ||
        (await activities
          .getByTestId('next-automation-empty')
          .isVisible()
          .catch(() => false)),
      wait
    )
    .toBe(true)
  await expect(activities.getByTestId('next-automation-activities-notice')).toHaveCount(0)

  // Scope toggle switches between session and workspace views.
  const toggle = activities.getByTestId('next-automation-scope-toggle')
  if ((await toggle.count()) > 0) {
    const before = await toggle.getAttribute('data-scope')
    await toggle.click()
    await expect(toggle).not.toHaveAttribute('data-scope', before ?? '', wait)
    await expect(activities.getByTestId('next-automation-activities-notice')).toHaveCount(0)
  }

  // Settings section loads independently without error.
  const settings = panel.getByTestId('next-automation-settings')
  await expect(settings).toBeVisible(wait)
  await expect
    .poll(
      async () =>
        (await settings
          .getByTestId('next-automation-settings-list')
          .isVisible()
          .catch(() => false)) ||
        (await settings
          .getByTestId('next-automation-settings-empty')
          .isVisible()
          .catch(() => false)),
      wait
    )
    .toBe(true)
  await expect(settings.getByTestId('next-automation-settings-notice')).toHaveCount(0)

  // Detail lookup error (invalid empty ID) stays isolated to the detail section.
  const showSubmit = panel.getByTestId('next-automation-show-submit')
  await panel.getByTestId('next-automation-show-id').fill('   ')
  await showSubmit.click()
  await expect(panel.getByTestId('next-automation-show-notice')).toHaveAttribute(
    'data-tone',
    'error',
    wait
  )
  await expect(activities.getByTestId('next-automation-activities-notice')).toHaveCount(0)
  await expect(settings.getByTestId('next-automation-settings-notice')).toHaveCount(0)

  await other.getByTestId('next-tool-more').click()
  await other.getByTestId('next-tool-automation').click()
  const second = other.getByTestId('next-automation-panel')
  for (const view of [panel, second]) {
    await view.getByTestId('next-automation-show-id').fill(waitId)
    await view.getByTestId('next-automation-show-submit').click()
    await expect(view.getByTestId('next-automation-show-session')).toHaveText('next-large', wait)
    await expect(view.getByTestId('next-automation-show-state')).toHaveText('waiting', wait)
    await expect(view.getByTestId('next-automation-cancel')).toBeEnabled(wait)
  }
  await panel.getByTestId('next-automation-cancel').click()
  await expect(panel.getByTestId('next-automation-cancel-notice')).toHaveAttribute(
    'data-tone',
    'ok',
    wait
  )
  await expect(panel.getByTestId('next-automation-show-state')).toHaveText('cancelled')
  await expect(panel.getByTestId('next-automation-cancel')).toHaveCount(0)
  await second.getByTestId('next-automation-cancel').click()
  await expect(second.getByTestId('next-automation-cancel-notice')).toHaveAttribute(
    'data-tone',
    'error',
    wait
  )
  await expect(second.getByTestId('next-automation-cancel')).toBeDisabled()
  await second.getByTestId('next-automation-cancel-refresh').click()
  await expect(second.getByTestId('next-automation-show-state')).toHaveText('cancelled', wait)
  await expect(second.getByTestId('next-automation-cancel')).toHaveCount(0)
  await second.getByTestId('next-automation-close').click()

  // Rereading the original ID must keep the persisted decision and composer.
  await panel.getByTestId('next-automation-refresh').click()
  await expect(panel.getByTestId('next-automation-refresh')).toBeEnabled(wait)
  await expect(panel.getByTestId('next-automation-show-state')).toHaveText('cancelled', wait)

  await dialog.getByTestId('next-automation-close').click()
  await expect(dialog).toHaveCount(0, wait)
  await expect.poll(() => more.evaluate((el) => document.activeElement === el)).toBe(true)
  await expect(composer).toHaveValue(originalDraft)
}
