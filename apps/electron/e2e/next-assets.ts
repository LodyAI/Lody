import { expect, type Page } from '../../../e2e/node_modules/@playwright/test'

const wait = { timeout: 15000 }

/**
 * Verifies lazy, bounded local attachment previews (`MessageAssets`) on an
 * already-open conversation window.
 *
 * Fixture note: if the visible messages contain no stored image/text
 * attachments, this legitimately asserts the honest empty state; seed a stored
 * local PNG/JPEG/GIF/WebP or UTF-8 text attachment under `session-files/<sid>/`
 * to exercise live chunk preview and ObjectURL revocation.
 */
export async function verifyNextAssets(page: Page, attachment?: { name: string; text: string }) {
  const composer = page.getByTestId('next-input')
  const originalDraft = await composer.inputValue()
  const message = attachment
    ? page
        .locator('[data-testid="next-message"][data-role="user"]')
        .filter({ hasText: attachment.name })
    : // Scrolling to the first row prepends older messages. Keep the same
      // attachment-free seeded row selected across that window update.
      page.locator('[data-testid="next-message"][data-message-id="msg-0998"]')
  await expect(message).toBeVisible(wait)

  // Collapsed by default: no eager asset list or preview loads on render.
  const toggle = message.getByTestId('next-assets-toggle')
  await expect(toggle).toBeVisible(wait)
  await expect(message.getByTestId('next-assets-panel')).toHaveCount(0)

  await toggle.click()
  const panel = message.getByTestId('next-assets-panel')
  await expect(panel).toBeVisible(wait)

  const list = panel.getByTestId('next-assets-list')
  const empty = panel.getByTestId('next-assets-empty')
  await expect(attachment ? list : empty).toBeVisible(wait)

  if (await list.isVisible()) {
    const readableBtn = list
      .locator('[data-testid="next-assets-item"][data-readable="true"]')
      .first()
      .getByTestId('next-assets-preview-btn')
    if (attachment) {
      await expect(readableBtn).toBeEnabled(wait)
      // Track revoked blob URLs without modifying app code.
      await page.evaluate(() => {
        const w = window as unknown as {
          __nxRevokedUrls?: string[]
          __nxOrigRevoke?: typeof URL.revokeObjectURL
        }
        w.__nxRevokedUrls = []
        w.__nxOrigRevoke = URL.revokeObjectURL.bind(URL)
        URL.revokeObjectURL = (url: string) => {
          w.__nxRevokedUrls?.push(url)
          w.__nxOrigRevoke?.(url)
        }
      })
      try {
        await readableBtn.click()
        const preview = panel.getByTestId('next-assets-preview')
        await expect(preview).toBeVisible(wait)
        const image = preview.getByTestId('next-assets-image')
        const text = preview.getByTestId('next-assets-text')
        await expect(text).toHaveText(attachment.text, wait)

        let blobUrl: string | null = null
        if (await image.isVisible()) {
          blobUrl = await image.getAttribute('src')
          expect(blobUrl).toMatch(/^blob:/)
          await expect
            .poll(() =>
              image.evaluate(
                (el) =>
                  (el as HTMLImageElement).complete && (el as HTMLImageElement).naturalWidth > 0
              )
            )
            .toBe(true)
        }

        await preview.getByTestId('next-assets-preview-close').click()
        await expect(preview).toHaveCount(0)
        if (blobUrl) {
          const revoked = await page.evaluate(
            () => (window as unknown as { __nxRevokedUrls?: string[] }).__nxRevokedUrls ?? []
          )
          expect(revoked).toContain(blobUrl)
        }
      } finally {
        await page.evaluate(() => {
          const w = window as unknown as {
            __nxRevokedUrls?: string[]
            __nxOrigRevoke?: typeof URL.revokeObjectURL
          }
          if (w.__nxOrigRevoke) {
            URL.revokeObjectURL = w.__nxOrigRevoke
            delete w.__nxOrigRevoke
          }
          delete w.__nxRevokedUrls
        })
      }
    }
  }

  await toggle.click()
  await expect(message.getByTestId('next-assets-panel')).toHaveCount(0)
  await expect(composer).toHaveValue(originalDraft)
}
