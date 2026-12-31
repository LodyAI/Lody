import { appendFile, mkdir, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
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
  const hugeName = 'e2e-huge-utf8.txt'
  const hugeDiskPath = join(fixtureDir, hugeName)
  const maxEditBytes = 10 * 1024 * 1024
  const winBytes = 32 * 1024
  const win0Prefix = 'WIN0-START\n'
  const splitEmoji = '😀' // 4-byte UTF-8 straddling byte offset 32768
  const win1Marker = 'WIN1-MARK\n'
  const pad0Len = winBytes - 2 - Buffer.byteLength(win0Prefix, 'utf8')
  const hugeHeader = Buffer.concat([
    Buffer.from(`${win0Prefix}${'a'.repeat(pad0Len)}`, 'utf8'),
    Buffer.from(splitEmoji, 'utf8'),
    Buffer.from(win1Marker, 'utf8')
  ])
  const hugeBuf = Buffer.concat([
    hugeHeader,
    Buffer.alloc(maxEditBytes + 4096 - hugeHeader.byteLength, 0x78)
  ])
  const expectedAllNames = Array.from(
    { length: FILE_COUNT },
    (_, i) => `item-${String(i).padStart(2, '0')}.txt`
  )
  const expectedAllSearchPaths = expectedAllNames.map((name) => `${FIXTURE_DIR_NAME}/${name}`)
  const expectedAllNamesSet = new Set(expectedAllNames)
  const expectedAllSearchSet = new Set(expectedAllSearchPaths)
  const midChangeName = 'mid-change.txt'
  const midChangePath = join(fixtureDir, midChangeName)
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

    // 2. Navigate into the synthetic directory and verify bounded 32+8 bidirectional pagination.
    const dirRow = panel.locator('.nxf-row').filter({ hasText: FIXTURE_DIR_NAME }).first()
    await expect(dirRow).toBeVisible({ timeout: 15000 })
    await dirRow.click()

    const moreBar = panel.locator('.nxf-more')
    const loadMoreBtn = moreBar.getByRole('button', { name: /^(Load more|加载更多)$/ })
    const prevPageBtn = moreBar.getByRole('button', { name: /^(Previous|上一页)$/ })
    const firstPageBtn = moreBar.getByRole('button', { name: /^(First|首页)$/ })
    const fileRows = panel.locator('button.nxf-row').filter({ hasText: /item-\d{2}\.txt$/ })
    await expect(loadMoreBtn).toBeVisible({ timeout: 15000 })
    await expect(fileRows).toHaveCount(32, { timeout: 15000 })
    await expect(moreBar).toContainText(/Page 1|第 1 页/)
    await expect(firstPageBtn).toHaveCount(0)
    await expect(prevPageBtn).toHaveCount(0)
    const dirPage1 = await fileRows.locator('.nxf-row-name').allTextContents()
    const dirPage1Set = new Set(dirPage1)
    expect(dirPage1Set.size).toBe(32)

    await loadMoreBtn.click()
    await expect(fileRows).toHaveCount(FILE_COUNT - 32, { timeout: 15000 })
    await expect(moreBar).toContainText(/Page 2|第 2 页/)
    await expect(firstPageBtn).toBeVisible()
    await expect(prevPageBtn).toBeVisible()
    await expect(loadMoreBtn).toHaveCount(0)
    const dirPage2 = await fileRows.locator('.nxf-row-name').allTextContents()
    const dirPage2Set = new Set(dirPage2)
    expect(dirPage2Set.size).toBe(FILE_COUNT - 32)
    for (const name of dirPage2) {
      expect(dirPage1Set.has(name)).toBe(false)
    }
    expect(new Set([...dirPage1, ...dirPage2])).toEqual(expectedAllNamesSet)

    // Previous returns to page 1 without retaining page 2 rows.
    await prevPageBtn.click()
    await expect(fileRows).toHaveCount(32, { timeout: 15000 })
    await expect(moreBar).toContainText(/Page 1|第 1 页/)
    await expect(firstPageBtn).toHaveCount(0)
    await expect(prevPageBtn).toHaveCount(0)
    await expect(loadMoreBtn).toBeVisible()
    const dirPage1AfterPrev = await fileRows.locator('.nxf-row-name').allTextContents()
    expect(new Set(dirPage1AfterPrev)).toEqual(dirPage1Set)
    for (const name of dirPage2Set) {
      expect(dirPage1AfterPrev).not.toContain(name)
    }

    // First from page 2 also returns cleanly to page 1.
    await loadMoreBtn.click()
    await expect(fileRows).toHaveCount(FILE_COUNT - 32, { timeout: 15000 })
    await firstPageBtn.click()
    await expect(fileRows).toHaveCount(32, { timeout: 15000 })
    await expect(moreBar).toContainText(/Page 1|第 1 页/)
    const dirPage1AfterFirst = await fileRows.locator('.nxf-row-name').allTextContents()
    expect(new Set(dirPage1AfterFirst)).toEqual(dirPage1Set)

    // Mutating the directory while paging rejects cursor advance without stitching new/old pages.
    const beforeDirStat = await stat(fixtureDir)
    await writeFile(midChangePath, 'mid\n', 'utf8')
    const afterDirStat = await stat(fixtureDir)
    if (afterDirStat.mtimeMs === beforeDirStat.mtimeMs) {
      const bumped = new Date(Math.floor(beforeDirStat.mtimeMs) + 1000)
      await utimes(fixtureDir, bumped, bumped)
    }
    await loadMoreBtn.click()
    const dirStaleBanner = panel.locator('.nxf-banner[data-tone="error"]').filter({
      hasText: /stale/
    })
    await expect(dirStaleBanner).toBeVisible({ timeout: 15000 })
    await expect(fileRows).toHaveCount(32)
    await expect(panel.locator('button.nxf-row').filter({ hasText: midChangeName })).toHaveCount(0)
    expect(new Set(await fileRows.locator('.nxf-row-name').allTextContents())).toEqual(dirPage1Set)
    await rm(midChangePath, { force: true })

    // 2b. Search pagination: bounded 32+8 forward/backward without losing or retaining rows.
    const searchInput = panel.getByTestId('next-files-search')
    const searchBtn = panel.getByRole('button', { name: /^(Search|搜索)$/ })
    const clearBtn = panel.getByRole('button', { name: /^(Clear|清除)$/ })
    await searchInput.fill(`${FIXTURE_DIR_NAME}/item-`)
    await searchBtn.click()

    const searchRows = panel
      .locator('button.nxf-row')
      .filter({ hasText: new RegExp(`${FIXTURE_DIR_NAME}/item-\\d{2}\\.txt$`) })
    await expect(searchRows).toHaveCount(32, { timeout: 15000 })
    await expect(moreBar).toContainText(/Page 1|第 1 页/)
    await expect(firstPageBtn).toHaveCount(0)
    await expect(prevPageBtn).toHaveCount(0)
    await expect(loadMoreBtn).toBeVisible()
    const searchPage1 = await searchRows.locator('.nxf-row-name').allTextContents()
    const searchPage1Set = new Set(searchPage1)
    expect(searchPage1Set.size).toBe(32)

    await loadMoreBtn.click()
    await expect(searchRows).toHaveCount(FILE_COUNT - 32, { timeout: 15000 })
    await expect(moreBar).toContainText(/Page 2|第 2 页/)
    await expect(firstPageBtn).toBeVisible()
    await expect(prevPageBtn).toBeVisible()
    await expect(loadMoreBtn).toHaveCount(0)
    const searchPage2 = await searchRows.locator('.nxf-row-name').allTextContents()
    const searchPage2Set = new Set(searchPage2)
    expect(searchPage2Set.size).toBe(FILE_COUNT - 32)
    for (const rel of searchPage2) {
      expect(searchPage1Set.has(rel)).toBe(false)
    }
    expect(new Set([...searchPage1, ...searchPage2])).toEqual(expectedAllSearchSet)

    await prevPageBtn.click()
    await expect(searchRows).toHaveCount(32, { timeout: 15000 })
    await expect(moreBar).toContainText(/Page 1|第 1 页/)
    await expect(firstPageBtn).toHaveCount(0)
    await expect(prevPageBtn).toHaveCount(0)
    await expect(loadMoreBtn).toBeVisible()
    expect(await searchRows.locator('.nxf-row-name').allTextContents()).toEqual(searchPage1)

    await loadMoreBtn.click()
    await expect(searchRows).toHaveCount(FILE_COUNT - 32, { timeout: 15000 })
    await firstPageBtn.click()
    await expect(searchRows).toHaveCount(32, { timeout: 15000 })
    expect(await searchRows.locator('.nxf-row-name').allTextContents()).toEqual(searchPage1)

    // 3. Search for the target file by path/name and open it.
    await clearBtn.click()
    await searchInput.fill(targetName)
    await searchBtn.click()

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

    // 8. Real >10 MiB UTF-8 file: read-only windowed paging across a split 4-byte emoji boundary.
    await writeFile(hugeDiskPath, hugeBuf)
    await openTrigger.click()
    await expect(dialog).toBeVisible({ timeout: 15000 })
    await expect(dialog).toHaveAttribute('data-tool', 'files')
    await expect(panel).toBeVisible({ timeout: 15000 })
    await searchInput.fill(hugeName)
    await searchBtn.click()
    const hugeRow = panel
      .locator('button.nxf-row')
      .filter({ hasText: `${FIXTURE_DIR_NAME}/${hugeName}` })
      .first()
    await expect(hugeRow).toBeVisible({ timeout: 15000 })
    await hugeRow.click()

    const winRange = panel.getByTestId('next-files-range')
    const winFirstBtn = panel.getByTestId('next-files-win-first')
    const winPrevBtn = panel.getByTestId('next-files-win-prev')
    const winNextBtn = panel.getByTestId('next-files-win-next')
    const totalHugeBytes = hugeBuf.byteLength
    const win0End = winBytes - 2
    const win1End = win0End + winBytes
    const win2End = win1End + winBytes
    const expectedWin0Text = hugeBuf.subarray(0, win0End).toString('utf8')
    const expectedWin1Text = hugeBuf.subarray(win0End, win1End).toString('utf8')

    await expect(editor).toBeVisible({ timeout: 20000 })
    await expect(editor).not.toBeEditable()
    await expect(panel.getByTestId('next-files-edit')).toHaveCount(0)
    await expect(saveBtn).toHaveCount(0)
    await expect(panel.locator('.nxf-badge')).toContainText(
      /(> 10 MiB, read-only|超过 10 MiB，只读)/
    )
    await expect(winRange).toHaveText(`0–${win0End} / ${totalHugeBytes} B`)
    await expect(winFirstBtn).toBeDisabled()
    await expect(winPrevBtn).toBeDisabled()
    await expect(winNextBtn).toBeEnabled()
    const win0Value = await editor.inputValue()
    expect(win0Value).toBe(expectedWin0Text)
    expect(win0Value.includes('\uFFFD')).toBe(false)
    expect(win0Value).not.toContain(win1Marker)

    // Next window starts at the exact trimmed UTF-8 offset with no lost/duplicated bytes.
    await winNextBtn.click()
    await expect(winRange).toHaveText(`${win0End}–${win1End} / ${totalHugeBytes} B`, {
      timeout: 15000
    })
    await expect(winFirstBtn).toBeEnabled()
    await expect(winPrevBtn).toBeEnabled()
    await expect(winNextBtn).toBeEnabled()
    const win1Value = await editor.inputValue()
    expect(win1Value).toBe(expectedWin1Text)
    expect(win1Value.startsWith(`${splitEmoji}${win1Marker}`)).toBe(true)
    expect(win1Value.includes('\uFFFD')).toBe(false)
    expect(win1Value).not.toContain(win0Prefix)

    // Prev returns cleanly to window 0 without keeping window 1 content.
    await winPrevBtn.click()
    await expect(winRange).toHaveText(`0–${win0End} / ${totalHugeBytes} B`, { timeout: 15000 })
    await expect(winFirstBtn).toBeDisabled()
    await expect(winPrevBtn).toBeDisabled()
    expect(await editor.inputValue()).toBe(expectedWin0Text)

    // Advance to window 2, then First returns to window 0.
    await winNextBtn.click()
    await expect(winRange).toHaveText(`${win0End}–${win1End} / ${totalHugeBytes} B`, {
      timeout: 15000
    })
    await winNextBtn.click()
    await expect(winRange).toHaveText(`${win1End}–${win2End} / ${totalHugeBytes} B`, {
      timeout: 15000
    })
    await winFirstBtn.click()
    await expect(winRange).toHaveText(`0–${win0End} / ${totalHugeBytes} B`, { timeout: 15000 })
    expect(await editor.inputValue()).toBe(expectedWin0Text)

    // File version change while paging rejects Next with stale and never stitches new bytes.
    await appendFile(hugeDiskPath, 'Z', 'utf8')
    await winNextBtn.click()
    const hugeStaleBanner = panel.locator('.nxf-banner[data-tone="error"]').filter({
      hasText: /stale/
    })
    await expect(hugeStaleBanner).toBeVisible({ timeout: 15000 })
    await expect(winRange).toHaveText(`0–${win0End} / ${totalHugeBytes} B`)
    expect(await editor.inputValue()).toBe(expectedWin0Text)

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
