import { expect, type Page } from '../../../e2e/node_modules/@playwright/test'

const wait = { timeout: 15000 }

async function selectPagedProject(
  panel: ReturnType<Page['getByTestId']>,
  prefix: string,
  projectId: string
): Promise<void> {
  const picker = panel.getByTestId(`${prefix}-picker`)
  const select = panel.getByTestId(`${prefix}-select`)
  const nextBtn = panel.getByTestId(`${prefix}-next`)
  await expect(picker).toBeVisible(wait)
  await expect(picker).toHaveAttribute('data-loading', 'false', wait)
  for (let page = 0; page < 10; page += 1) {
    const hasOption = await select
      .locator('option')
      .evaluateAll(
        (opts, id) => opts.some((opt) => (opt as HTMLOptionElement).value === id),
        projectId
      )
    if (hasOption) {
      await select.selectOption(projectId)
      return
    }
    if ((await nextBtn.count()) === 0) break
    await nextBtn.click()
    await expect(picker).toHaveAttribute('data-loading', 'false', wait)
  }
  throw new Error(`Registered project option not found in paginated picker: ${prefix}`)
}

/**
 * Verifies the K1 Preferences panel against a window that already has
 * LARGE_SESSION_ID selected. Mutated values are restored before returning.
 */
export async function verifyNextPreferences(first: Page, projectId?: string) {
  const composer = first.getByTestId('next-input')
  const originalComposer = await composer.inputValue()

  const open = async () => {
    const dialog = first.getByTestId('next-workspace-tool')
    await first.getByTestId('next-tool-more').click()
    await first.getByTestId('next-tool-preferences').click()
    await expect(dialog).toHaveAttribute('data-tool', 'preferences', wait)
    const panel = dialog.getByTestId('next-preferences-panel')
    await expect(panel).toBeVisible(wait)
    await expect.poll(() => panel.evaluate((el) => el.contains(document.activeElement))).toBe(true)
    return panel
  }

  const close = async () => {
    const more = first.getByTestId('next-tool-more')
    const dialog = first.getByTestId('next-workspace-tool')
    await dialog.getByTestId('next-preferences-close').click()
    await expect(dialog).toHaveCount(0)
    await expect.poll(() => more.evaluate((el) => document.activeElement === el)).toBe(true)
  }

  // Host scope: unconditional conversationSearch.enabled toggle persists and restores.
  let panel = await open()
  const searchState = panel.getByTestId('next-pref-search-state')
  await expect(searchState).toBeVisible(wait)
  const initialSearch = (await searchState.textContent())?.trim() ?? ''
  await panel.getByTestId('next-pref-search-toggle').click()
  await expect(searchState).not.toHaveText(initialSearch, wait)
  const toggledSearch = (await searchState.textContent())?.trim() ?? ''
  await close()

  panel = await open()
  await expect(panel.getByTestId('next-pref-search-state')).toHaveText(toggledSearch, wait)
  await panel.getByTestId('next-pref-search-toggle').click()
  await expect(panel.getByTestId('next-pref-search-state')).toHaveText(initialSearch, wait)

  // Session scope: draft survives refresh, CAS title/pin persist and restore, read-only keys stay non-writable.
  await panel.getByTestId('next-pref-tab-session').click()
  const titleValue = panel.getByTestId('next-pref-title-value')
  const titleInput = panel.getByTestId('next-pref-title-input')
  await expect(titleValue).toBeVisible(wait)
  const originalTitle = (await titleValue.textContent())?.trim() ?? ''

  await titleInput.fill('Unsaved title draft')
  await panel.getByTestId('next-preferences-refresh').click()
  await expect(titleInput).toHaveValue('Unsaved title draft', wait)

  const tempTitle = `Pref check ${Date.now()}`
  await titleInput.fill(tempTitle)
  await panel.getByTestId('next-pref-title-save').click()
  await expect(titleValue).toHaveText(tempTitle, wait)

  const pinState = panel.getByTestId('next-pref-pin-state')
  const originalPin = (await pinState.textContent())?.trim() ?? ''
  await panel.getByTestId('next-pref-pin-toggle').click()
  await expect(pinState).not.toHaveText(originalPin, wait)
  const toggledPin = (await pinState.textContent())?.trim() ?? ''

  for (const roKey of ['session.titleSource', 'session.isArchived']) {
    const ro = panel.getByTestId(`next-pref-readonly-${roKey}`)
    await expect(ro).toBeVisible(wait)
    await expect(ro.locator('button')).toHaveCount(0)
  }

  // Reopen to confirm persistence, then restore original title & pin state.
  await close()
  panel = await open()
  await panel.getByTestId('next-pref-tab-session').click()
  await expect(panel.getByTestId('next-pref-title-value')).toHaveText(tempTitle, wait)
  await expect(panel.getByTestId('next-pref-pin-state')).toHaveText(toggledPin, wait)

  if (originalTitle && originalTitle !== 'Not set' && originalTitle !== '未设置') {
    await panel.getByTestId('next-pref-title-input').fill(originalTitle)
    await panel.getByTestId('next-pref-title-save').click()
    await expect(panel.getByTestId('next-pref-title-value')).toHaveText(originalTitle, wait)
  }
  await panel.getByTestId('next-pref-pin-toggle').click()
  await expect(panel.getByTestId('next-pref-pin-state')).toHaveText(originalPin, wait)

  // Workspace scope exposes self-only CAS-backed workspace.gitIdentity preference.
  await panel.getByTestId('next-pref-tab-workspace').click()
  await expect(panel.getByTestId('next-pref-gap-workspace')).toHaveCount(0)
  await expect(panel.getByTestId('next-pref-title-input')).toHaveCount(0)
  await expect(panel.getByTestId('next-pref-search-toggle')).toHaveCount(0)
  const gitCard = panel.getByTestId('next-pref-git-identity')
  const gitSource = panel.getByTestId('next-pref-git-identity-source')
  const gitMode = panel.getByTestId('next-pref-git-identity-mode')
  const gitOverride = panel.getByTestId('next-pref-git-identity-override')
  await expect(gitCard).toBeVisible(wait)
  await expect(gitSource).toHaveText(/Default|默认/, wait)
  await expect(gitMode).toHaveValue('auto', wait)
  await expect(gitOverride).not.toBeChecked()

  // Unsaved draft survives refresh, and invalid custom email is rejected without saving.
  await gitMode.selectOption('custom')
  const gitName = panel.getByTestId('next-pref-git-identity-name')
  const gitEmail = panel.getByTestId('next-pref-git-identity-email')
  await gitName.fill('Unsaved Author')
  await gitEmail.fill('unsaved@example.invalid')
  await panel.getByTestId('next-preferences-refresh').click()
  await expect(gitMode).toHaveValue('custom', wait)
  await expect(gitName).toHaveValue('Unsaved Author', wait)
  await expect(gitEmail).toHaveValue('unsaved@example.invalid', wait)

  await gitEmail.fill('not-an-email')
  await panel.getByTestId('next-pref-git-identity-save').click()
  await expect(panel.getByTestId('next-preferences-notice')).toHaveAttribute(
    'data-tone',
    'error',
    wait
  )
  await expect(gitSource).toHaveText(/Default|默认/, wait)

  // Save a valid custom identity with override enabled, then confirm persistence across reopen.
  await gitName.fill('E2E Author')
  await gitEmail.fill('e2e-author@example.com')
  await gitOverride.check()
  await panel.getByTestId('next-pref-git-identity-save').click()
  await expect(panel.getByTestId('next-preferences-notice')).toHaveAttribute(
    'data-tone',
    'ok',
    wait
  )
  await expect(gitSource).toHaveText(/Explicit override|显式覆盖/, wait)
  await close()

  panel = await open()
  await panel.getByTestId('next-pref-tab-workspace').click()
  await expect(panel.getByTestId('next-pref-git-identity-source')).toHaveText(
    /Explicit override|显式覆盖/,
    wait
  )
  await expect(panel.getByTestId('next-pref-git-identity-mode')).toHaveValue('custom', wait)
  await expect(panel.getByTestId('next-pref-git-identity-override')).toBeChecked()
  await expect(panel.getByTestId('next-pref-git-identity-name')).toHaveValue('E2E Author', wait)
  await expect(panel.getByTestId('next-pref-git-identity-email')).toHaveValue(
    'e2e-author@example.com',
    wait
  )

  // Clear restores default identity and persists across reopen.
  await panel.getByTestId('next-pref-git-identity-clear').click()
  await expect(panel.getByTestId('next-pref-git-identity-source')).toHaveText(/Default|默认/, wait)
  await expect(panel.getByTestId('next-pref-git-identity-mode')).toHaveValue('auto', wait)
  await expect(panel.getByTestId('next-pref-git-identity-override')).not.toBeChecked()
  await expect(panel.getByTestId('next-pref-git-identity-name')).toHaveCount(0)
  await expect(panel.getByTestId('next-pref-git-identity-email')).toHaveCount(0)
  await close()

  panel = await open()
  await panel.getByTestId('next-pref-tab-workspace').click()
  await expect(panel.getByTestId('next-pref-git-identity-source')).toHaveText(/Default|默认/, wait)
  await expect(panel.getByTestId('next-pref-git-identity-mode')).toHaveValue('auto', wait)
  await expect(panel.getByTestId('next-pref-git-identity-override')).not.toBeChecked()

  // Machine scope exposes real CAS-backed default MCP preferences.
  await panel.getByTestId('next-pref-tab-machine').click()
  await expect(panel.getByTestId('next-pref-gap-machine')).toHaveCount(0)
  await expect(panel.getByTestId('next-pref-mcp-machine')).toBeVisible(wait)
  const machineInput = panel.getByTestId('next-pref-mcp-input-machine')
  await expect(machineInput).toBeVisible(wait)
  await expect(panel.getByTestId('next-pref-title-input')).toHaveCount(0)
  await expect(panel.getByTestId('next-pref-search-toggle')).toHaveCount(0)
  await machineInput.fill('unsaved-mcp-draft')
  await panel.getByTestId('next-preferences-refresh').click()
  await expect(machineInput).toHaveValue('unsaved-mcp-draft', wait)
  await panel.getByTestId('next-pref-mcp-save-machine').click()
  await expect(panel.getByTestId('next-preferences-notice')).toBeVisible(wait)
  await panel.getByTestId('next-pref-mcp-clear-machine').click()

  // Project scope exposes CAS-backed default MCP preferences with persistence & reset.
  if (projectId) {
    await panel.getByTestId('next-pref-tab-project').click()
    await expect(panel.getByLabel(/Project ID|项目 ID/)).toHaveCount(0)
    await selectPagedProject(panel, 'next-pref-project', projectId)
    await expect(panel.getByTestId('next-pref-gap-project')).toHaveCount(0)
    const projectCard = panel.getByTestId('next-pref-mcp-project')
    await expect(projectCard).toBeVisible(wait)
    const projectMcpInput = panel.getByTestId('next-pref-mcp-input-project')
    await projectMcpInput.fill('unknown-mcp-e2e-check')
    await panel.getByTestId('next-pref-mcp-save-project').click()
    await expect(panel.getByTestId('next-preferences-notice')).toBeVisible(wait)

    // Saving an empty list writes an explicit CAS override that survives panel reopen.
    await projectMcpInput.fill('')
    await panel.getByTestId('next-pref-mcp-save-project').click()
    await expect(projectCard).toContainText(/Explicit override|显式覆盖/, wait)
    await close()

    panel = await open()
    await panel.getByTestId('next-pref-tab-project').click()
    await expect(panel.getByTestId('next-pref-mcp-project')).toHaveCount(0)
    await selectPagedProject(panel, 'next-pref-project', projectId)
    await expect(panel.getByTestId('next-pref-mcp-project')).toContainText(
      /Explicit override|显式覆盖/,
      wait
    )
    await panel.getByTestId('next-pref-mcp-clear-project').click()
    await expect(panel.getByTestId('next-pref-mcp-project')).toContainText(
      /Default enabled set|Inherited from machine|系统默认集合|继承自机器默认/,
      wait
    )
  }

  await close()
  await expect(composer).toHaveValue(originalComposer)
}
