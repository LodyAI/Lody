import { expect, type Page } from '../../../e2e/node_modules/@playwright/test'

const wait = { timeout: 15000 }

/**
 * Verifies the K1 Preferences panel against a window that already has
 * LARGE_SESSION_ID selected. Mutated values are restored before returning.
 */
export async function verifyNextPreferences(first: Page) {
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

  // Unsupported scopes render honest backend gap reports with no fake controls.
  for (const scope of ['workspace', 'machine'] as const) {
    await panel.getByTestId(`next-pref-tab-${scope}`).click()
    await expect(panel.getByTestId(`next-pref-gap-${scope}`)).toBeVisible(wait)
    await expect(panel.getByTestId('next-pref-title-input')).toHaveCount(0)
    await expect(panel.getByTestId('next-pref-search-toggle')).toHaveCount(0)
  }

  await close()
  await expect(composer).toHaveValue(originalComposer)
}
