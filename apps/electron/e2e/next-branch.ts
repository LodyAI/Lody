import { expect, type Page } from '../../../e2e/node_modules/@playwright/test'
import { verifyNextAssets } from './next-assets'

const wait = { timeout: 15000 }

/**
 * Verifies the Next branch/relations panel against the active LARGE_SESSION_ID window.
 *
 * Seeded data needed for full positive assertions beyond empty/error paths:
 * - A completed assistant turn ID on LARGE_SESSION_ID for a positive `fork` assertion.
 * - A second unarchived root session ID to test positive `setParent` + detach round-trip.
 * - A dirty git worktree on the source project to trigger SOURCE_WORKTREE_DIRTY confirmation.
 */
export async function verifyNextBranch(first: Page) {
  const composer = first.getByTestId('next-input')
  const original = await composer.inputValue()
  const title = first.locator('h1.nx-header-title')
  const originalTitle = await title.innerText()
  const dialog = first.getByTestId('next-workspace-tool')
  const more = first.getByTestId('next-tool-more')

  await more.click()
  await first.getByTestId('next-tool-branch').click()
  await expect(dialog).toHaveAttribute('data-tool', 'branch', wait)
  const panel = dialog.getByTestId('next-branch-panel')
  await expect(panel).toBeVisible(wait)
  await expect.poll(() => panel.evaluate((el) => el.contains(document.activeElement))).toBe(true)

  // Honest read-only relations state: children index is explicitly unavailable.
  await expect(panel.getByTestId('next-branch-relations')).toBeVisible(wait)
  await expect(panel.getByTestId('next-branch-children-unavailable')).toBeVisible(wait)
  await expect(panel.getByTestId('next-branch-parent-session')).toBeVisible(wait)
  await expect(panel.getByTestId('next-branch-parent-conversation')).toBeVisible(wait)

  // Unsupported capabilities must not expose fake controls.
  await expect(panel.getByTestId('next-branch-new-child')).toHaveCount(0)
  await expect(panel.getByTestId('next-branch-proposal-decide')).toHaveCount(0)

  // Context switch disables side-panel placement for non-shared targets.
  const sidePanel = panel.getByTestId('next-branch-side-panel')
  await sidePanel.check()
  await expect(sidePanel).toBeChecked()
  await panel.getByTestId('next-branch-context').selectOption('new-worktree')
  await expect(sidePanel).toBeDisabled()
  await expect(sidePanel).not.toBeChecked()
  await panel.getByTestId('next-branch-context').selectOption('shared')
  await expect(sidePanel).toBeEnabled()

  // Invalid/missing parent must surface a real error and preserve user input.
  const parentInput = panel.getByTestId('next-branch-parent-input')
  await parentInput.fill('missing-parent-session-id')
  await panel.getByTestId('next-branch-parent-save').click()
  await expect(panel.getByTestId('next-branch-notice')).toHaveAttribute('data-tone', 'error', wait)
  await expect(parentInput).toHaveValue('missing-parent-session-id')

  // Non-existent turn ID must fail honestly without crashing or clearing input.
  const turnInput = panel.getByTestId('next-branch-turn-input')
  await turnInput.fill('non-existent-turn-id')
  await panel.getByTestId('next-branch-fork').click()
  await expect(panel.getByTestId('next-branch-notice')).toHaveAttribute('data-tone', 'error', wait)
  await expect(turnInput).toHaveValue('non-existent-turn-id')

  await panel.getByTestId('next-branch-close').click()
  await expect(dialog).toHaveCount(0)
  await expect.poll(() => more.evaluate((el) => document.activeElement === el)).toBe(true)
  await expect(composer).toHaveValue(original)

  await more.click()
  await first.getByTestId('next-tool-branch').click()
  await expect(panel.getByTestId('next-branch-relations')).toBeVisible(wait)
  const tabTitle = panel.getByTestId('next-branch-tab-title-input')
  await tabTitle.fill('Local review')
  await panel.getByTestId('next-branch-tab-create').click()
  const result = panel.getByTestId('next-branch-tab-result')
  await expect(result).toHaveAttribute('data-closed', 'false', wait)
  await expect(result).toContainText('Local review')
  const id = await result.locator('.nxb-id').innerText()
  expect(id).toMatch(/^[0-9a-f-]{36}$/)
  await result.getByTestId('next-branch-tab-close').click()
  await expect(result).toHaveAttribute('data-closed', 'true', wait)
  await result.getByTestId('next-branch-tab-reopen').click()
  await expect(result).toHaveAttribute('data-closed', 'false', wait)
  await expect(result.locator('.nxb-id')).toHaveText(id)
  await result.getByTestId('next-branch-tab-open').click()
  await expect(dialog).toHaveCount(0)
  await expect(title).toHaveText('Local review', wait)
  await expect(first.getByTestId('next-message')).toHaveCount(0, wait)
  await more.click()
  await first.getByTestId('next-tool-branch').click()
  await expect(panel.getByTestId('next-branch-parent-session')).toContainText(originalTitle, wait)
  await panel.getByTestId('next-branch-tab-close-current').click()
  await expect(dialog).toHaveCount(0, wait)
  await expect(title).toHaveText(originalTitle, wait)
  await expect(composer).toHaveValue(original)
}

/** Verify one replacement on the real isolated builtin session, including
 * retained media readback. There is no configured provider for this fixture. */
export async function verifyNextRichEdit(page: Page) {
  const users = page.locator('[data-testid="next-message"][data-role="user"]')
  const open = page.getByTestId('next-edit-message')
  const editor = page.getByTestId('next-edit-input')
  const retained = page.getByTestId('next-edit-preserved')
  const original = 'Original rich message'
  const edited = 'Edited 🚲 message'
  await expect(users).toContainText(original, wait)
  await open.click()
  await expect(editor).toHaveValue(original, wait)
  await expect(retained).toContainText('report.txt')
  await expect(retained).toContainText(/1 quote|1 条引用/)
  await expect(retained).not.toContainText('session-files')
  await editor.fill(edited)
  await page.getByTestId('next-edit-cancel').click()
  await expect(editor).toHaveCount(0)
  await expect(users).toContainText(original)
  await open.click()
  await expect(editor).toHaveValue(original, wait)
  await editor.fill(edited)
  await page.getByTestId('next-edit-submit').click()
  await expect(users).toHaveCount(1, wait)
  await expect(users).toContainText(edited, wait)
  await expect(users).not.toContainText(original)
  await expect(users).toHaveAttribute('data-message-id', /^edit-/, wait)
  await expect(page.getByTestId('next-edit-recovery')).toHaveCount(0, wait)
  await verifyNextAssets(page, {
    name: 'report.txt',
    text: 'Retained text in the original attachment.'
  })
  await open.click()
  await expect(editor).toHaveValue(edited, wait)
  await expect(retained).toContainText('report.txt')
  await expect(retained).toContainText(/1 quote|1 条引用/)
  await page.getByTestId('next-edit-cancel').click()
}
