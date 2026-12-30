import { expect, type Page } from '../../../e2e/node_modules/@playwright/test'

const wait = { timeout: 15000 }

/**
 * Verifies the read-only Desktop Next Workflow resource browser against real
 * `nextWorkflow` (`op: "resources"`) IPC: switches across Role/Prompt/Schedule
 * tabs, steps through pagination if `next-workflow-more` is present without
 * duplicating item IDs, refreshes cleanly, confirms no preview/install controls
 * remain, and preserves the composer draft and focus restoration on close.
 */
export async function verifyNextWorkflow(page: Page): Promise<void> {
  const composer = page.getByTestId('next-input')
  const originalDraft = await composer.inputValue()

  const more = page.getByTestId('next-tool-more')
  const dialog = page.getByTestId('next-workspace-tool')
  await more.click()
  await page.getByTestId('next-tool-workflow').click()
  await expect(dialog).toHaveAttribute('data-tool', 'workflow', wait)

  const panel = dialog.getByTestId('next-workflow-panel')
  await expect(panel).toBeVisible(wait)
  await expect.poll(() => panel.evaluate((el) => el.contains(document.activeElement))).toBe(true)

  // Confirm fake preview controls are completely absent.
  await expect(panel.locator('input[type="file"]')).toHaveCount(0)
  await expect(panel.getByTestId('next-workflow-preview-result')).toHaveCount(0)

  for (const kind of ['role', 'prompt', 'schedule'] as const) {
    const tab = panel.getByTestId(`next-workflow-tab-${kind}`)
    await tab.click()
    await expect(tab).toHaveAttribute('aria-selected', 'true', wait)
    await expect(panel.getByTestId('next-workflow-refresh')).toBeEnabled(wait)

    const items = panel.getByTestId('next-workflow-item')
    const empty = panel.getByTestId('next-workflow-empty')
    await expect(items.or(empty).first()).toBeVisible(wait)
    await expect(panel.getByTestId('next-workflow-notice')).toHaveCount(0)

    // Walk bounded pagination when more pages exist; ensure no duplicate IDs appear.
    const loadMore = panel.getByTestId('next-workflow-more')
    let prevCount = await items.count()
    for (let step = 0; step < 5; step += 1) {
      if ((await loadMore.count()) === 0) break
      await loadMore.click()
      await expect(panel.getByTestId('next-workflow-refresh')).toBeEnabled(wait)
      const nextCount = await items.count()
      expect(nextCount).toBeGreaterThanOrEqual(prevCount)
      prevCount = nextCount
    }
    const ids = await items
      .locator('.nxw-mono')
      .evaluateAll((els) =>
        els.map((el) => el.textContent ?? '').filter((s) => s && !s.startsWith('/'))
      )
    expect(new Set(ids).size).toBe(ids.length)
  }

  // Refresh reloads the active tab cleanly without errors.
  await panel.getByTestId('next-workflow-refresh').click()
  await expect(panel.getByTestId('next-workflow-refresh')).toBeEnabled(wait)
  await expect(panel.getByTestId('next-workflow-notice')).toHaveCount(0)

  await panel.getByTestId('next-workflow-close').click()
  await expect(dialog).toHaveCount(0, wait)
  await expect.poll(() => more.evaluate((el) => document.activeElement === el)).toBe(true)
  await expect(composer).toHaveValue(originalDraft)
}
