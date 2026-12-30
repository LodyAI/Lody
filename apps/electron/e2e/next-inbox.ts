import { expect, type Page } from '../../../e2e/node_modules/@playwright/test'

const wait = { timeout: 15000 }

/**
 * Verifies the read/cancel-only Inbox panel on a normal clean workspace.
 * Never creates or runs automations and never mutates real user data.
 */
export async function verifyNextInbox(first: Page) {
  const composer = first.getByTestId('next-input')
  const originalDraft = await composer.inputValue()

  const entry = first.getByTestId('next-tool-inbox')
  if (!(await entry.isVisible())) {
    await first.getByTestId('next-tool-more').click()
  }
  await entry.click()

  const dialog = first.getByTestId('next-workspace-tool')
  await expect(dialog).toHaveAttribute('data-tool', 'inbox', wait)
  const panel = dialog.getByTestId('next-inbox-panel')
  await expect(panel).toBeVisible(wait)
  await expect.poll(() => panel.evaluate((el) => el.contains(document.activeElement))).toBe(true)

  // No create/run automation affordances may appear in the inbox surface.
  await expect(
    panel.getByRole('button', { name: /^(New|Create|Run now|新建|立即运行)$/ })
  ).toHaveCount(0)

  const opsTab = panel.getByTestId('next-inbox-tab-operations')
  if (await opsTab.isEnabled()) {
    await opsTab.click()
    await expect(opsTab).toHaveAttribute('aria-selected', 'true')
    const emptyOps = panel.getByTestId('next-inbox-empty')
    const listOps = panel.getByTestId('next-inbox-list')
    await expect(emptyOps.or(listOps)).toBeVisible(wait)
    if (await emptyOps.isVisible()) {
      await expect(panel.getByTestId('next-inbox-cancel')).toHaveCount(0)
    }
  }

  const activitiesTab = panel.getByTestId('next-inbox-tab-activities')
  await activitiesTab.click()
  await expect(activitiesTab).toHaveAttribute('aria-selected', 'true')
  const emptyAct = panel.getByTestId('next-inbox-empty')
  const listAct = panel.getByTestId('next-inbox-list')
  await expect(emptyAct.or(listAct)).toBeVisible(wait)
  if (await emptyAct.isVisible()) {
    await expect(panel.getByTestId('next-inbox-cancel')).toHaveCount(0)
  }

  const refresh = panel.getByTestId('next-inbox-refresh')
  await refresh.click()
  await expect(refresh).toBeEnabled(wait)
  await expect(emptyAct.or(listAct)).toBeVisible(wait)

  await panel.getByTestId('next-inbox-close').click()
  await expect(dialog).toHaveCount(0)
  await expect(composer).toHaveValue(originalDraft)
}
