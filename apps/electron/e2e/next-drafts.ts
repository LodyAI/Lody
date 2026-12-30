import { randomUUID } from 'node:crypto'
import { expect, type Page } from '../../../e2e/node_modules/@playwright/test'

const DRAFT_WAIT_TIMEOUT_MS = 15_000

async function readSelectedSessionId(page: Page): Promise<string> {
  const selected = page.locator('[data-testid="next-session"][aria-selected="true"]').first()
  await expect(selected).toBeVisible({ timeout: DRAFT_WAIT_TIMEOUT_MS })
  const sessionId = await selected.getAttribute('data-session-id')
  expect(sessionId).toBeTruthy()
  return sessionId!
}

function sessionRow(page: Page, sessionId: string) {
  return page.locator(`[data-testid="next-session"][data-session-id="${sessionId}"]`)
}

async function selectSession(page: Page, sessionId: string): Promise<void> {
  const row = sessionRow(page, sessionId)
  await expect(row).toBeVisible({ timeout: DRAFT_WAIT_TIMEOUT_MS })
  if ((await row.getAttribute('aria-selected')) !== 'true') {
    await row.click()
    await expect(row).toHaveAttribute('aria-selected', 'true', { timeout: DRAFT_WAIT_TIMEOUT_MS })
  }
}

/**
 * Verifies per-window in-memory session draft lifecycle (protocol §10.3):
 * 1. Switching between two sessions in one window preserves each session's own draft.
 * 2. Clearing one session's draft does not affect the other.
 * 3. Closing the window discards its session drafts so a brand-new window sees both empty.
 *
 * Does not repeat the existing concurrent two-window (`draft-0`/`draft-1`) assertion in
 * `desktop-next.spec.ts`. Pass a secondary window as `page` so closing it keeps the app alive,
 * and supply `openFreshWindow` to open a new connected window (e.g. via `app.openWindow`).
 */
export async function exerciseDrafts(
  page: Page,
  openFreshWindow: (sessionId: string) => Promise<Page>
): Promise<Page> {
  const sessionA = await readSelectedSessionId(page)
  const otherRow = page.locator('[data-testid="next-session"][aria-selected="false"]').first()
  await expect(otherRow).toBeVisible({ timeout: DRAFT_WAIT_TIMEOUT_MS })
  const sessionB = await otherRow.getAttribute('data-session-id')
  expect(sessionB).toBeTruthy()
  expect(sessionB).not.toBe(sessionA)

  const input = page.getByTestId('next-input')
  const draftA = `draft-mem-a-${randomUUID().slice(0, 8)}`
  const draftB = `draft-mem-b-${randomUUID().slice(0, 8)}`

  await expect(input).toBeEnabled({ timeout: DRAFT_WAIT_TIMEOUT_MS })
  await expect(input).toHaveValue('', { timeout: DRAFT_WAIT_TIMEOUT_MS })

  // 1. Distinct drafts survive switching back and forth within one window.
  await input.fill(draftA)
  await selectSession(page, sessionB!)
  await expect(input).toBeEnabled({ timeout: DRAFT_WAIT_TIMEOUT_MS })
  await expect(input).toHaveValue('', { timeout: DRAFT_WAIT_TIMEOUT_MS })
  await input.fill(draftB)

  await selectSession(page, sessionA)
  await expect(input).toHaveValue(draftA, { timeout: DRAFT_WAIT_TIMEOUT_MS })
  await selectSession(page, sessionB!)
  await expect(input).toHaveValue(draftB, { timeout: DRAFT_WAIT_TIMEOUT_MS })

  // 2. Clearing one session leaves the other session's draft intact.
  await input.fill('')
  await selectSession(page, sessionA)
  await expect(input).toHaveValue(draftA, { timeout: DRAFT_WAIT_TIMEOUT_MS })
  await selectSession(page, sessionB!)
  await expect(input).toHaveValue('', { timeout: DRAFT_WAIT_TIMEOUT_MS })

  // Keep a non-empty draft on sessionA right before closing so absence in the new window is proven.
  await selectSession(page, sessionA)
  await expect(input).toHaveValue(draftA, { timeout: DRAFT_WAIT_TIMEOUT_MS })
  await page.close()

  // 3. A brand-new window must not recover in-memory drafts from the closed window.
  const fresh = await openFreshWindow(sessionA)
  await expect(fresh.getByTestId('next-shell')).toBeVisible({ timeout: DRAFT_WAIT_TIMEOUT_MS })
  await expect(fresh.getByTestId('next-connection')).toHaveAttribute('data-state', 'connected', {
    timeout: DRAFT_WAIT_TIMEOUT_MS
  })
  const freshInput = fresh.getByTestId('next-input')
  await selectSession(fresh, sessionA)
  await expect(freshInput).toBeEnabled({ timeout: DRAFT_WAIT_TIMEOUT_MS })
  await expect(freshInput).toHaveValue('', { timeout: DRAFT_WAIT_TIMEOUT_MS })
  await selectSession(fresh, sessionB!)
  await expect(freshInput).toBeEnabled({ timeout: DRAFT_WAIT_TIMEOUT_MS })
  await expect(freshInput).toHaveValue('', { timeout: DRAFT_WAIT_TIMEOUT_MS })
  return fresh
}
