import { expect, type Locator, type Page } from '../../../e2e/node_modules/@playwright/test'

const DRAFT_SAVED_RE = /Draft saved locally|草稿已保存在本机/
const WAIT_TIMEOUT_MS = 30000

async function waitForReady(page: Page): Promise<void> {
  await expect(page.getByTestId('next-shell')).toBeVisible({ timeout: WAIT_TIMEOUT_MS })
  await expect(page.getByTestId('next-list')).toBeVisible({ timeout: WAIT_TIMEOUT_MS })
  await expect(page.getByTestId('next-connection')).toHaveAttribute('data-state', 'connected', {
    timeout: WAIT_TIMEOUT_MS
  })
}

async function firstSelectableValue(select: Locator): Promise<string> {
  const value = await select.evaluate((el) => {
    const htmlSelect = el as HTMLSelectElement
    if (htmlSelect.value) return htmlSelect.value
    for (const option of Array.from(htmlSelect.options)) {
      if (!option.disabled && option.value) return option.value
    }
    return ''
  })
  expect(value, 'expected at least one selectable option').not.toBe('')
  return value
}

/**
 * Verifies that the Next new-session composer draft (title, project, agent) persists
 * across a full page reload via the backend `nextComposer` CAS store, then clears the
 * synthetic draft and restores the caller's initial form state.
 *
 * Call in the `empty` scenario after connection is ready and before clicking `next-create`.
 */
export async function verifyNewSessionDraft(page: Page): Promise<void> {
  const titleInput = page.getByTestId('next-new-title')
  const projectSelect = page.getByTestId('next-new-project')
  const agentSelect = page.getByTestId('next-new-agent')
  const discardButton = page.getByTestId('next-new-discard')
  const conflictBanner = page.getByTestId('next-new-conflict')
  const savedBadge = page.getByText(DRAFT_SAVED_RE)

  const startedOpen = await titleInput.isVisible()
  if (!startedOpen) {
    await page.getByTestId('next-new-session').click()
    await expect(titleInput).toBeVisible()
  }

  await expect(projectSelect).toBeEnabled({ timeout: 15000 })
  await expect(agentSelect).toBeEnabled({ timeout: 15000 })

  const initialTitle = await titleInput.inputValue()
  const initialProject = await projectSelect.inputValue()
  const initialAgent = await agentSelect.inputValue()

  const chosenProject = await firstSelectableValue(projectSelect)
  const chosenAgent = await firstSelectableValue(agentSelect)
  const draftTitle = `Draft check ${Date.now().toString(36).slice(-6)}`

  // Wait for the title save before changing selects so stale React refs cannot drop it.
  await titleInput.fill(draftTitle)
  await expect(savedBadge).toBeVisible({ timeout: 15000 })
  if ((await projectSelect.inputValue()) !== chosenProject) {
    await projectSelect.selectOption(chosenProject)
    await expect(savedBadge).toBeVisible({ timeout: 15000 })
  }
  if ((await agentSelect.inputValue()) !== chosenAgent) {
    await agentSelect.selectOption(chosenAgent)
    await expect(savedBadge).toBeVisible({ timeout: 15000 })
  }
  await expect(conflictBanner).toBeHidden()

  // Reload and confirm the backend restores the exact saved draft.
  await page.reload({ waitUntil: 'domcontentloaded' })
  await waitForReady(page)

  await page.getByTestId('next-new-session').click()
  await expect(titleInput).toBeVisible()
  await expect(projectSelect).toBeEnabled({ timeout: 15000 })
  await expect(agentSelect).toBeEnabled({ timeout: 15000 })

  await expect(titleInput).toHaveValue(draftTitle, { timeout: 15000 })
  await expect(projectSelect).toHaveValue(chosenProject, { timeout: 15000 })
  await expect(agentSelect).toHaveValue(chosenAgent, { timeout: 15000 })
  await expect(conflictBanner).toBeHidden()

  // Clear via the real discard path so the backend writes a tombstone.
  await expect(discardButton).toBeVisible()
  await discardButton.click()
  await expect(titleInput).toHaveValue('', { timeout: 15000 })
  await expect(discardButton).toBeHidden({ timeout: 15000 })
  await expect(savedBadge).toBeHidden({ timeout: 15000 })

  // Restore any values the caller had entered before this verification ran.
  if (initialTitle) {
    await titleInput.fill(initialTitle)
    await expect(savedBadge).toBeVisible({ timeout: 15000 })
  }
  if (initialProject) {
    await projectSelect.selectOption(initialProject)
    await expect(savedBadge).toBeVisible({ timeout: 15000 })
  }
  if (initialAgent) {
    await agentSelect.selectOption(initialAgent)
    await expect(savedBadge).toBeVisible({ timeout: 15000 })
  }
  await expect(conflictBanner).toBeHidden()

  if (!startedOpen) {
    await page.getByTestId('next-new-session').click()
    await expect(titleInput).toBeHidden()
  }
}
