import { expect, type Page } from '../../../e2e/node_modules/@playwright/test'

const wait = { timeout: 15000 }

/**
 * Verifies the read-only Desktop Next Workflow resource browser against real
 * `nextWorkflow` (`op: "resources"`) IPC: switches across Role/Prompt/Schedule
 * tabs, validates single-page replacement and bidirectional pagination (Next,
 * Previous, First) with disjoint cross-page IDs when more pages exist, refreshes
 * cleanly, confirms no preview/install controls remain, and preserves the
 * composer draft and focus restoration on close.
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

    const readPageIds = async (): Promise<string[]> =>
      items
        .locator('.nxw-mono')
        .evaluateAll((els) =>
          els.map((el) => el.textContent ?? '').filter((s) => s && !s.startsWith('/'))
        )

    const firstBtn = panel.getByTestId('next-workflow-first')
    const prevBtn = panel.getByTestId('next-workflow-prev')
    const nextBtn = panel.getByTestId('next-workflow-more')
    await expect(firstBtn).toHaveCount(0)
    await expect(prevBtn).toHaveCount(0)

    // Walk bounded single-page forward pagination; verify page cap and disjoint IDs across pages.
    const firstPageIds = await readPageIds()
    expect(firstPageIds.length).toBeLessThanOrEqual(20)
    expect(new Set(firstPageIds).size).toBe(firstPageIds.length)
    const seenIds = new Set<string>(firstPageIds)
    const visitedPages: string[][] = [firstPageIds]

    for (let step = 0; step < 5; step += 1) {
      if ((await nextBtn.count()) === 0) break
      const prevIds = visitedPages[visitedPages.length - 1]
      await nextBtn.click()
      await expect(panel.getByTestId('next-workflow-refresh')).toBeEnabled(wait)
      await expect
        .poll(async () => JSON.stringify(await readPageIds()), wait)
        .not.toBe(JSON.stringify(prevIds))
      const pageIds = await readPageIds()
      expect(pageIds.length).toBeLessThanOrEqual(20)
      expect(new Set(pageIds).size).toBe(pageIds.length)
      for (const id of pageIds) {
        expect(seenIds.has(id)).toBe(false)
        seenIds.add(id)
      }
      visitedPages.push(pageIds)
    }

    // Verify backward navigation restores previous page and First returns cleanly to page 1.
    if (visitedPages.length > 1) {
      await expect(prevBtn).toBeVisible(wait)
      await expect(firstBtn).toBeVisible(wait)
      await prevBtn.click()
      await expect(panel.getByTestId('next-workflow-refresh')).toBeEnabled(wait)
      await expect.poll(readPageIds, wait).toEqual(visitedPages[visitedPages.length - 2])

      if (visitedPages.length > 2) {
        await expect(firstBtn).toBeVisible(wait)
        await firstBtn.click()
        await expect(panel.getByTestId('next-workflow-refresh')).toBeEnabled(wait)
        await expect.poll(readPageIds, wait).toEqual(firstPageIds)
      }
      await expect(firstBtn).toHaveCount(0, wait)
      await expect(prevBtn).toHaveCount(0, wait)
    }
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
