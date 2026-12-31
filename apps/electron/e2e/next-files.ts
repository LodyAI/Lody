import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, type Page } from '../../../e2e/node_modules/@playwright/test'

const FIXTURE_DIR_NAME = 'e2e-files'
const FILE_COUNT = 40

/**
 * End-to-end verification for Desktop Next `FilesPanel` (`nextFiles`) against a
 * real local temporary git project opened in `page`. No production code is patched.
 */
export async function verifyNextFiles(page: Page, repoDir: string): Promise<void> {
  const fixtureDir = join(repoDir, FIXTURE_DIR_NAME)
  const targetIndex = FILE_COUNT - 1
  const targetName = `item-${String(targetIndex).padStart(2, '0')}.txt`
  const targetRelPath = `${FIXTURE_DIR_NAME}/${targetName}`
  const targetDiskPath = join(fixtureDir, targetName)
  const initialContent = `initial-${targetIndex}\n`
  const editedContent = `edited-${targetIndex}\n`
  const externalContent = `external-${targetIndex}\n`
  const conflictDraft = `conflict-draft-${targetIndex}\n`
  const largeName = 'e2e-large.txt'
  const largeDiskPath = join(fixtureDir, largeName)
  const largeInitial = `${'0123456789abcdef\n'.repeat(6000)}` // ~102 KiB (> 32 KiB)
  const largeEdited = `LARGE-START\n${largeInitial}LARGE-END\n`
  const openTrigger = page.getByTestId('next-tool-files')
  const dialog = page.getByTestId('next-workspace-tool')
  const panel = dialog.getByTestId('next-files-panel')

  await mkdir(fixtureDir, { recursive: true })
  try {
    await Promise.all(
      Array.from({ length: FILE_COUNT }, (_, i) => {
        const name = `item-${String(i).padStart(2, '0')}.txt`
        return writeFile(join(fixtureDir, name), `initial-${i}\n`, 'utf8')
      })
    )

    // 1. Open FilesPanel via the workspace tool trigger.
    await openTrigger.click()
    await expect(dialog).toBeVisible({ timeout: 15000 })
    await expect(dialog).toHaveAttribute('data-tool', 'files')
    await expect(panel).toBeVisible({ timeout: 15000 })

    // 2. Navigate into the synthetic directory and verify pagination (`limit = 32`).
    const dirRow = panel.locator('.nxf-row').filter({ hasText: FIXTURE_DIR_NAME }).first()
    await expect(dirRow).toBeVisible({ timeout: 15000 })
    await dirRow.click()

    const loadMoreBtn = panel.getByRole('button', { name: /^(Load more|加载更多)$/ })
    await expect(loadMoreBtn).toBeVisible({ timeout: 15000 })
    const fileRows = panel.locator('button.nxf-row').filter({ hasText: /item-\d{2}\.txt$/ })
    await expect(fileRows).toHaveCount(32, { timeout: 15000 })

    await loadMoreBtn.click()
    await expect(fileRows).toHaveCount(FILE_COUNT, { timeout: 15000 })
    await expect(panel.locator('button.nxf-row').filter({ hasText: targetName })).toBeVisible()
    await expect(loadMoreBtn).toHaveCount(0)

    // 3. Search for the target file by path/name and open it.
    const searchInput = panel.getByTestId('next-files-search')
    await searchInput.fill(targetName)
    await panel.getByRole('button', { name: /^(Search|搜索)$/ }).click()

    const matchRow = panel.locator('button.nxf-row').filter({ hasText: targetRelPath }).first()
    await expect(matchRow).toBeVisible({ timeout: 15000 })
    await matchRow.click()

    const editor = panel.getByTestId('next-files-editor')
    const saveBtn = panel.getByTestId('next-files-save')
    await expect(editor).toBeVisible({ timeout: 15000 })
    await expect(editor).toHaveValue(initialContent)
    await expect(editor).toBeEditable()
    await expect(saveBtn).toBeDisabled()

    // 4. Local edit & real save verified directly on disk.
    await editor.fill(editedContent)
    await expect(saveBtn).toBeEnabled()
    await saveBtn.click()
    await expect(panel.locator('.nxf-banner[data-tone="ok"]')).toBeVisible({ timeout: 15000 })
    await expect
      .poll(() => readFile(targetDiskPath, 'utf8'), { timeout: 10000 })
      .toBe(editedContent)
    await expect(saveBtn).toBeDisabled()

    // 5. External version change -> conflict preserves draft and does not overwrite disk.
    await writeFile(targetDiskPath, externalContent, 'utf8')
    await editor.fill(conflictDraft)
    await expect(saveBtn).toBeEnabled()
    await saveBtn.click()

    const conflictBanner = panel.locator('.nxf-banner[data-tone="warning"]').filter({
      hasText: /digest_mismatch/
    })
    await expect(conflictBanner).toBeVisible({ timeout: 15000 })
    await expect(conflictBanner).toContainText('readable_text')
    await expect(editor).toHaveValue(conflictDraft)
    expect(await readFile(targetDiskPath, 'utf8')).toBe(externalContent)

    // 6. Close guard blocks dismissal, traps focus on Stay, and closes only after explicit Discard.
    const closeBtn = panel.getByTestId('next-files-close')
    const guard = panel.getByTestId('next-files-guard')
    const stayBtn = panel.getByTestId('next-files-guard-stay')
    const discardBtn = panel.getByTestId('next-files-guard-discard')

    await closeBtn.click()
    await expect(guard).toBeVisible({ timeout: 5000 })
    await expect(panel).toBeVisible()
    await expect(stayBtn).toBeFocused()

    await stayBtn.click()
    await expect(guard).toHaveCount(0)
    await expect(panel).toBeVisible()
    await expect(editor).toHaveValue(conflictDraft)

    await closeBtn.click()
    await expect(guard).toBeVisible({ timeout: 5000 })
    await discardBtn.click()
    await expect(dialog).toHaveCount(0, { timeout: 5000 })

    // 7. 100 KiB file: seed after pagination assertions so sorting never perturbs page 1.
    await writeFile(largeDiskPath, largeInitial, 'utf8')
    await openTrigger.click()
    await expect(dialog).toBeVisible({ timeout: 15000 })
    await expect(dialog).toHaveAttribute('data-tool', 'files')
    await expect(panel).toBeVisible({ timeout: 15000 })
    await searchInput.fill(largeName)
    await panel.getByRole('button', { name: /^(Search|搜索)$/ }).click()
    const largeRow = panel
      .locator('button.nxf-row')
      .filter({ hasText: `${FIXTURE_DIR_NAME}/${largeName}` })
      .first()
    await expect(largeRow).toBeVisible({ timeout: 15000 })
    await largeRow.click()

    await expect(editor).toBeVisible({ timeout: 15000 })
    await expect(editor).not.toBeEditable()
    const initialPreview = await editor.inputValue()
    expect(Buffer.byteLength(initialPreview, 'utf8')).toBeLessThan(
      Buffer.byteLength(largeInitial, 'utf8')
    )

    const editBtn = panel.getByTestId('next-files-edit')
    await expect(editBtn).toBeVisible({ timeout: 15000 })
    await editBtn.click()
    await expect(editor).toBeEditable({ timeout: 20000 })
    await expect(editor).toHaveValue(largeInitial)

    // Exercise real edits at both ends without replacing all 6,000 lines via CDP.
    await editor.focus()
    await editor.press('ControlOrMeta+Home')
    await editor.pressSequentially('LARGE-START')
    await editor.press('Enter')
    await editor.press('ControlOrMeta+End')
    await editor.pressSequentially('LARGE-END')
    await editor.press('Enter')
    await expect(editor).toHaveValue(largeEdited)
    await expect(saveBtn).toBeEnabled()
    await saveBtn.click()
    await expect(panel.locator('.nxf-banner[data-tone="ok"]')).toBeVisible({ timeout: 20000 })
    await expect.poll(() => readFile(largeDiskPath, 'utf8'), { timeout: 15000 }).toBe(largeEdited)

    await closeBtn.click()
    await expect(dialog).toHaveCount(0, { timeout: 5000 })
    await expect.poll(() => openTrigger.evaluate((el) => document.activeElement === el)).toBe(true)
  } finally {
    await rm(fixtureDir, { recursive: true, force: true }).catch(() => {})
  }
}

const AT_FIXTURE_DIR = 'e2e-at-files'
const AT_FILE_COUNT = 12

export async function verifyNextFileMention(page: Page, repoDir: string): Promise<void> {
  const fixtureDir = join(repoDir, AT_FIXTURE_DIR)
  const outsideFile = join(tmpdir(), `lody-e2e-outside-${Date.now()}.txt`)
  const escapeLinkRel = `${AT_FIXTURE_DIR}/at-escape-link.txt`
  const firstRel = `${AT_FIXTURE_DIR}/at-00.txt`
  const maxItems = 10
  const input = page.getByTestId('next-input')
  const menu = page.getByTestId('next-file-suggest')
  const items = menu.getByTestId('next-file-suggest-item')
  const messages = page.getByTestId('next-message')

  await mkdir(fixtureDir, { recursive: true })
  await writeFile(outsideFile, 'outside-secret\n', 'utf8')
  try {
    await Promise.all([
      ...Array.from({ length: AT_FILE_COUNT }, (_, i) =>
        writeFile(join(fixtureDir, `at-${String(i).padStart(2, '0')}.txt`), `at-${i}\n`, 'utf8')
      ),
      symlink(outsideFile, join(fixtureDir, 'at-escape-link.txt')).catch(() => undefined)
    ])
    const messageCountBefore = await messages.count()

    // 1. Trigger with `@`, verify `SUGGEST_MAX_RESULTS` cap, safe relative paths, and symlink exclusion.
    await input.fill(`Check @${AT_FIXTURE_DIR}/at-`)
    await expect(menu).toBeVisible({ timeout: 10000 })
    await expect.poll(async () => items.count(), { timeout: 10000 }).toBe(maxItems)
    const menuText = (await menu.textContent()) ?? ''
    expect(menuText).toContain(firstRel)
    expect(menuText).not.toContain(repoDir)
    expect(menuText).not.toContain(outsideFile)
    expect(menuText).not.toContain(escapeLinkRel)
    expect(await items.nth(0).getAttribute('aria-selected')).toBe('true')

    // 2. Non-trigger boundaries (email, namespaced `@ns:`, absolute prefix) stay closed.
    for (const ignored of ['user@example.com', '@ns:foo', '@/etc/passwd', '@~root']) {
      await input.fill(ignored)
      await expect(menu).toBeHidden({ timeout: 5000 })
    }

    // 3. Traversal query never returns parent or host paths.
    await input.fill('Check @../../etc/passwd')
    await expect.poll(async () => items.count(), { timeout: 10000 }).toBe(0)

    // 4. No-match query renders explicit empty state with zero fabricated rows.
    await input.fill(`Check @${AT_FIXTURE_DIR}/no-such-file-xyz`)
    await expect.poll(async () => items.count(), { timeout: 10000 }).toBe(0)
    await expect(menu.getByTestId('next-file-suggest-empty')).toBeVisible({ timeout: 10000 })

    // 5. Escape dismisses menu, keeps draft, and stays dismissed on the same `@` start index.
    const dismissedDraft = `Check @${AT_FIXTURE_DIR}/at-`
    await input.fill(dismissedDraft)
    await expect(menu).toBeVisible({ timeout: 10000 })
    await input.press('Escape')
    await expect(menu).toBeHidden({ timeout: 5000 })
    await expect(input).toHaveValue(dismissedDraft)
    await input.press('Backspace')
    await input.pressSequentially('-')
    await expect(menu).toBeHidden({ timeout: 1500 })

    // 6. Fresh `@` token (new `start` offset): ArrowDown + Enter replaces token, appends space, never sends.
    await input.fill(`Review  @${AT_FIXTURE_DIR}/at-`)
    await expect(menu).toBeVisible({ timeout: 10000 })
    await expect.poll(async () => items.count(), { timeout: 10000 }).toBe(maxItems)
    await input.press('ArrowDown')
    await expect(items.nth(1)).toHaveAttribute('aria-selected', 'true')
    const pickedEnter = ((await items.nth(1).textContent()) ?? '').trim()
    await input.press('Enter')
    await expect(menu).toBeHidden({ timeout: 5000 })
    await expect(input).toHaveValue(`Review  @${pickedEnter} `)
    expect(await messages.count()).toBe(messageCountBefore)

    // 7. Pointer selection (`mousedown`) replaces only the active token and never sends.
    await input.fill(`Open @${AT_FIXTURE_DIR}/at-00`)
    await expect(menu).toBeVisible({ timeout: 10000 })
    await expect(items.first()).toContainText(firstRel)
    await items.first().click()
    await expect(menu).toBeHidden({ timeout: 5000 })
    await expect(input).toHaveValue(`Open @${firstRel} `)
    expect(await messages.count()).toBe(messageCountBefore)

    // 8. Mid-sentence `Tab` selection preserves prefix and trailing text without sending.
    const trailing = ' after'
    const midDraft = `Before @${AT_FIXTURE_DIR}/at-00${trailing}`
    await input.fill(midDraft)
    await input.focus()
    for (let i = 0; i < trailing.length; i += 1) {
      await input.press('ArrowLeft')
    }
    await expect(menu).toBeVisible({ timeout: 10000 })
    await expect(items.first()).toContainText(firstRel)
    await input.press('Tab')
    await expect(menu).toBeHidden({ timeout: 5000 })
    await expect(input).toHaveValue(`Before @${firstRel} after`)
    expect(await messages.count()).toBe(messageCountBefore)

    // 9. Query switch while candidates are displayed clears stale rows before new search settles.
    const loadingHint = menu.getByTestId('next-file-suggest-loading')
    await input.fill(`Check @${AT_FIXTURE_DIR}/at-00`)
    await expect(menu).toBeVisible({ timeout: 10000 })
    await expect(items.first()).toContainText(firstRel)

    const switchedDraft = `Check @${AT_FIXTURE_DIR}/no-such-file-switch`
    await input.fill(switchedDraft)
    await expect(items).toHaveCount(0)
    await expect(loadingHint).toBeVisible()
    // Dispatch Tab keydown without blurring so the in-flight query settles into
    // empty state; ConversationPane only prevents default Tab when items exist,
    // so a real press('Tab') while loading triggers onBlur and cancels search.
    await input.evaluate((el) => {
      el.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
      )
    })
    await expect(input).toHaveValue(switchedDraft)
    expect(await messages.count()).toBe(messageCountBefore)
    await expect(menu.getByTestId('next-file-suggest-empty')).toBeVisible({ timeout: 10000 })
    await expect(items).toHaveCount(0)
    await input.press('Tab')
    await expect(input).toHaveValue(switchedDraft)
    expect(await messages.count()).toBe(messageCountBefore)

    // 10. Deterministic IME composition and immediate confirm Enter never insert stale paths or send.
    const imeDraft = `Check @${AT_FIXTURE_DIR}/at-00`
    await input.fill(imeDraft)
    await expect(menu).toBeVisible({ timeout: 10000 })
    await expect(items.first()).toContainText(firstRel)
    const imeResults = await input.evaluate((el) => {
      el.focus()
      el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '文' }))
      const composingEnter = new KeyboardEvent('keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true,
        isComposing: true
      })
      el.dispatchEvent(composingEnter)
      el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '文' }))
      const trailingEnter = new KeyboardEvent('keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true
      })
      el.dispatchEvent(trailingEnter)
      return {
        composingPrevented: composingEnter.defaultPrevented,
        trailingPrevented: trailingEnter.defaultPrevented
      }
    })
    expect(imeResults.composingPrevented).toBe(false)
    expect(imeResults.trailingPrevented).toBe(false)
    await expect(input).toHaveValue(imeDraft)
    expect(await messages.count()).toBe(messageCountBefore)

    // 11. Clearing the draft closes any menu cleanly.
    await input.fill('')
    await expect(menu).toBeHidden({ timeout: 5000 })
  } finally {
    await rm(fixtureDir, { recursive: true, force: true }).catch(() => {})
    await rm(outsideFile, { force: true }).catch(() => {})
  }
}
