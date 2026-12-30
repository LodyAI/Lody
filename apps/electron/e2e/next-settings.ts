import { expect, type Page } from '../../../e2e/node_modules/@playwright/test'

/** Run in the seeded, isolated profile once both windows have opened the same conversation. */
export async function checkNextSettings(first: Page, second: Page) {
  const sizeKey = 'lody-conversation-font-size'
  const wideKey = 'lody-conversation-wide-mode'
  const raw = (key: string) => second.evaluate((name) => localStorage.getItem(name), key)
  const expectSize = async (page: Page, pixels: number) => {
    await expect(page.getByTestId('next-input')).toHaveCSS('font-size', `${pixels}px`)
    await expect(
      page.locator('.nx-message:not([data-role="system"]) .nx-message-body').first()
    ).toHaveCSS('font-size', `${pixels}px`)
  }

  // An older renderer wrote a preset. Reading it must not rewrite its representation.
  await first.evaluate((key) => localStorage.setItem(key, JSON.stringify('large')), sizeKey)
  await expectSize(second, 16)
  await second.getByTestId('next-settings-toggle').click()
  const picker = second.getByTestId('next-settings-size')
  await expect(picker).toHaveValue('16')
  expect(await raw(sizeKey)).toBe('"large"')
  await picker.selectOption('13')
  await expectSize(first, 13)
  expect(await raw(sizeKey)).toBe('13')
  await second.keyboard.press('Escape')
  await expect(second.getByTestId('next-settings-panel')).toBeHidden()

  await first.getByTestId('next-settings-toggle').click()
  await first.getByTestId('next-settings-wide').check()
  for (const page of [first, second]) {
    await expect(page.locator('.nx-history-inner')).toHaveCSS('max-width', 'none')
    await expect(page.locator('.nx-composer')).toHaveCSS('max-width', 'none')
    await expectSize(page, 13)
  }

  // Mutate the owner between the first window's read and its edit. Storage
  // events go only to other windows, making the stale edit deterministic.
  const size = first.getByTestId('next-settings-size')
  await size.evaluate((element, key) => {
    if (!(element instanceof HTMLSelectElement)) throw new Error('Missing size selector')
    localStorage.setItem(key, '14.5')
    element.value = '12'
    element.dispatchEvent(new Event('change', { bubbles: true }))
  }, sizeKey)
  const conflict = first.getByTestId('next-settings-issue-size')
  await expect(conflict).toContainText(/Changed in another window|其他窗口已修改/)
  await expectSize(first, 15)
  await expectSize(second, 15)
  expect(await raw(sizeKey)).toBe('14.5')
  await expect(first.getByTestId('next-settings-retry-size')).toContainText('12 px')
  await first.getByTestId('next-settings-retry-size').click()
  await expect(conflict).toBeHidden()
  await expectSize(second, 12)

  // Reset just one field. A false override remains distinct from inheritance.
  await first.getByTestId('next-settings-reset-size').click()
  await expectSize(second, 14)
  expect(await raw(sizeKey)).toBeNull()
  expect(await raw(wideKey)).toBe('true')
  await first.getByTestId('next-settings-wide').uncheck()
  await expect(second.locator('.nx-history-inner')).toHaveCSS('max-width', '760px')
  expect(await raw(wideKey)).toBe('false')
  await first.getByTestId('next-settings-reset-wide').click()
  await expect(first.getByTestId('next-settings-reset-wide')).toBeDisabled()
  await expect.poll(() => raw(wideKey)).toBeNull()

  // An unreadable stored value should survive until the user explicitly resets it.
  await second.evaluate((key) => localStorage.setItem(key, '{bad'), sizeKey)
  await expect(conflict).toContainText(/unreadable|无法读取/)
  await expectSize(first, 14)
  expect(await raw(sizeKey)).toBe('{bad')
  await first.getByTestId('next-settings-reset-size').click()
  await expect(conflict).toBeHidden()
  await expect.poll(() => raw(sizeKey)).toBeNull()
  await first.keyboard.press('Escape')
  await expect(first.getByTestId('next-settings-panel')).toBeHidden()
}
