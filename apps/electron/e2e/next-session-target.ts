import {
  expect,
  type ElectronApplication,
  type Page
} from '../../../e2e/node_modules/@playwright/test'

const WAIT = { timeout: 25000 }
const TARGET_SESSION_ID = 'next-session-56'
const TARGET_TITLE = 'Session 56'
const TARGET_MESSAGE = 'Seeded message for Session 56'

async function selectedSessionId(page: Page): Promise<string | null> {
  const loc = page.locator('[data-testid="next-session"][aria-selected="true"]')
  return (await loc.count()) > 0 ? loc.first().getAttribute('data-session-id') : null
}

/**
 * Verifies real main-process `open-url` handling for the local channel scheme
 * `lody-oss://session/<id>?workspace=<lw_>` navigates `first` without forwarding
 * to stable. Raw-URL suppression and wrong-workspace rejection are covered by
 * main/renderer unit tests.
 */
export async function verifyNextSessionTarget(
  first: Page,
  app: ElectronApplication,
  workspaceId: string
): Promise<void> {
  expect(workspaceId).toMatch(/^[A-Za-z0-9_-]+$/)
  await expect(first.getByTestId('next-connection')).toHaveAttribute(
    'data-state',
    'connected',
    WAIT
  )

  if ((await selectedSessionId(first)) === TARGET_SESSION_ID) {
    await first.getByTestId('next-search').fill('Session 58')
    const other = first.locator('[data-testid="next-session"][data-session-id="next-session-58"]')
    await expect(other).toBeVisible(WAIT)
    await other.click()
    await expect.poll(() => selectedSessionId(first), WAIT).toBe('next-session-58')
    await first.getByTestId('next-search').fill('')
  }

  await first.bringToFront()
  const targetUrl = `lody-oss://session/${TARGET_SESSION_ID}?workspace=${workspaceId}`
  const prevented = await app.evaluate(({ app }, link) => {
    let handled = false
    app.emit(
      'open-url',
      {
        preventDefault: () => {
          handled = true
        }
      },
      link
    )
    return handled
  }, targetUrl)
  expect(prevented, 'main open-url listener must accept lody-oss://session link').toBe(true)

  await expect.poll(() => selectedSessionId(first), WAIT).toBe(TARGET_SESSION_ID)
  await expect(first.locator('h1.nx-header-title')).toHaveText(TARGET_TITLE, WAIT)
  await expect(first.getByTestId('next-history')).toContainText(TARGET_MESSAGE, WAIT)
  expect(first.url()).not.toContain('://session/')
}
