import { randomUUID } from 'node:crypto'
import { expect, type Locator, type Page } from '../../../e2e/node_modules/@playwright/test'

const wait = { timeout: 15000 }
const pollWait = { timeout: 20000, intervals: [200, 400, 600] }

interface InteractionContext {
  title: string
  kind: string
  toolCallId: string
  userTurnId: string
  generation: string
}

async function openInteractions(page: Page): Promise<Locator> {
  const dialog = page.getByTestId('next-workspace-tool')
  await page.getByTestId('next-tool-more').click()
  await page.getByTestId('next-tool-interactions').click()
  await expect(dialog).toHaveAttribute('data-tool', 'interactions', wait)
  const panel = dialog.getByTestId('next-interactions-panel')
  await expect(panel).toBeVisible(wait)
  await expect.poll(() => panel.evaluate((el) => el.contains(document.activeElement))).toBe(true)
  return panel
}

async function closeInteractions(page: Page): Promise<void> {
  const more = page.getByTestId('next-tool-more')
  const dialog = page.getByTestId('next-workspace-tool')
  await dialog.getByTestId('next-interactions-close').click()
  await expect(dialog).toHaveCount(0, wait)
  await expect.poll(() => more.evaluate((el) => document.activeElement === el)).toBe(true)
}

async function openInlineInteractions(page: Page): Promise<Locator> {
  const inline = page.getByTestId('next-inline-interactions')
  await expect(inline).toBeVisible(pollWait)
  return inline
}

async function assertInlineResolved(inline: Locator): Promise<void> {
  await expect
    .poll(async () => {
      if ((await inline.count()) === 0) return 'closed'
      const tone = await inline
        .getByTestId('next-inline-interactions-notice')
        .getAttribute('data-tone', { timeout: 1000 })
        .catch(() => null)
      return tone === 'ok' ? 'ok' : null
    }, wait)
    .toMatch(/^(ok|closed)$/)
}

async function waitForReadyItemByTitle(
  panel: Locator,
  expectedTitle: string,
  refreshTestId = 'next-interactions-refresh'
): Promise<Locator> {
  const refresh = panel.getByTestId(refreshTestId)
  const matching = panel.getByTestId('next-interaction-item').filter({
    hasText: expectedTitle
  })

  await expect
    .poll(async () => {
      if ((await matching.count()) > 0 && (await matching.first().isEnabled())) {
        return true
      }
      if (await refresh.isEnabled()) {
        await refresh.click().catch(() => {})
      }
      return (await matching.count()) > 0 && (await matching.first().isEnabled())
    }, pollWait)
    .toBe(true)

  return matching.first()
}

function parseMetaValue(raw: string): string {
  const idx = raw.indexOf(':')
  return (idx >= 0 ? raw.slice(idx + 1) : raw).trim()
}

async function expandAndVerifyContext(
  panel: Locator,
  expectedTitle: string,
  expectedKind: string,
  refreshTestId = 'next-interactions-refresh'
): Promise<InteractionContext> {
  const item = await waitForReadyItemByTitle(panel, expectedTitle, refreshTestId)
  const summaryTitle = item.locator('.nxi-summary-title')
  await expect(summaryTitle).toHaveText(expectedTitle, wait)
  await expect(summaryTitle).not.toHaveAttribute('data-missing', 'true')
  const summaryToolCallId = (
    (await item.locator('.nxi-summary-meta > .nxi-mono').textContent()) ?? ''
  ).trim()
  expect(summaryToolCallId).toBeTruthy()

  // Deadline is optional; when rendered it must be non-empty.
  const deadline = item.locator('.nxi-deadline')
  if ((await deadline.count()) > 0) {
    await expect(deadline).toBeVisible(wait)
    expect(((await deadline.textContent()) ?? '').trim().length).toBeGreaterThan(0)
  }

  await expect(item).toBeEnabled(wait)
  if ((await item.getAttribute('aria-expanded')) !== 'true') {
    await item.click()
  }
  await expect(item).toHaveAttribute('aria-expanded', 'true', wait)

  const context = panel.getByTestId('next-interaction-context')
  await expect(context).toBeVisible(wait)
  await expect(panel.getByTestId('next-interaction-missing-context')).toHaveCount(0)

  const titleEl = panel.getByTestId('next-interaction-title')
  await expect(titleEl).toHaveText(expectedTitle, wait)
  const kindEl = panel.getByTestId('next-interaction-kind')
  await expect(kindEl).toHaveText(expectedKind, wait)

  const metaSpans = panel.getByTestId('next-interaction-meta').locator('span')
  await expect(metaSpans).toHaveCount(3, wait)
  const toolCallId = parseMetaValue((await metaSpans.nth(0).textContent()) ?? '')
  const userTurnId = parseMetaValue((await metaSpans.nth(1).textContent()) ?? '')
  const generation = parseMetaValue((await metaSpans.nth(2).textContent()) ?? '')
  expect(toolCallId).toBe(summaryToolCallId)
  expect(userTurnId).toBeTruthy()
  expect(generation).toMatch(/^\d+$/)

  const allowOpt = panel.locator('input[data-testid="next-interaction-option"][value="allow-once"]')
  const rejectOpt = panel.locator(
    'input[data-testid="next-interaction-option"][value="reject-once"]'
  )
  await expect(allowOpt).toBeEnabled(wait)
  await expect(rejectOpt).toBeEnabled(wait)
  await expect(panel.getByTestId('next-interaction-submit')).toBeDisabled()

  return { title: expectedTitle, kind: expectedKind, toolCallId, userTurnId, generation }
}

async function assertStaleReplayRejected(panel: Locator): Promise<void> {
  await expect(panel.getByTestId('next-interactions-notice')).toHaveAttribute(
    'data-tone',
    'error',
    wait
  )
  await expect(panel.getByTestId('next-interaction-item')).toHaveCount(0, wait)
  const refresh = panel.getByTestId('next-interactions-refresh')
  await expect(refresh).toBeEnabled(wait)
  await refresh.click()
  await expect(panel.getByTestId('next-interactions-empty')).toBeVisible(wait)
}

async function sendPrompt(page: Page, prompt: string): Promise<void> {
  const input = page.getByTestId('next-input')
  await input.fill(prompt)
  await page.getByTestId('next-send').click()
  await expect(input).toHaveValue('', wait)
}

function assistantMessages(page: Page): Locator {
  return page.locator('[data-testid="next-message"][data-role="assistant"]')
}

async function waitForOutcome(page: Page, expected: string): Promise<void> {
  await expect
    .poll(async () => ((await assistantMessages(page).last().textContent()) ?? '').trim(), wait)
    .toContain(expected)
}

/**
 * Verifies real `scripted-acp` permission requests across two windows already open on the
 * same `LARGE_SESSION_ID` conversation (e.g. right after `verifyNextServices(first, fresh)`).
 */
export async function verifyNextPermission(first: Page, second: Page): Promise<void> {
  // 1. Allow once inline on `first`; keep tool panel open on `second` and verify it cannot replay.
  const allowTitle = `Approve synthetic allow ${randomUUID().slice(0, 8)}`
  await sendPrompt(first, `[MARK:${allowTitle}] [SCRIPTED:PERMISSION:${allowTitle}]`)

  const allowFirst = await openInlineInteractions(first)
  const allowSecond = await openInteractions(second)
  const allowCtxFirst = await expandAndVerifyContext(
    allowFirst,
    allowTitle,
    'edit',
    'next-inline-interactions-refresh'
  )
  const allowCtxSecond = await expandAndVerifyContext(allowSecond, allowTitle, 'edit')
  expect(allowCtxSecond).toEqual(allowCtxFirst)

  await allowFirst
    .locator('input[data-testid="next-interaction-option"][value="allow-once"]')
    .check()
  const firstSubmit = allowFirst.getByTestId('next-interaction-submit')
  await expect(firstSubmit).toBeEnabled(wait)
  await firstSubmit.click()
  await assertInlineResolved(allowFirst)

  const secondReject = allowSecond.getByTestId('next-interaction-reject')
  await expect(secondReject).toBeEnabled(wait)
  await secondReject.click()
  await assertStaleReplayRejected(allowSecond)

  await closeInteractions(second)
  await expect(allowFirst).toHaveCount(0, wait)

  await waitForOutcome(first, 'Permission outcome: allow-once')
  await waitForOutcome(second, 'Permission outcome: allow-once')

  // 2. Decline/cancel inline on `first`; confirm `second`'s tool panel cannot replay allow-once.
  //    Match by unique title and turn ID because `scripted-acp` reuses `tool-call-1` on restart.
  const cancelTitle = `Approve synthetic cancel ${randomUUID().slice(0, 8)}`
  await sendPrompt(first, `[MARK:${cancelTitle}] [SCRIPTED:PERMISSION:${cancelTitle}]`)

  const cancelFirst = await openInlineInteractions(first)
  const cancelSecond = await openInteractions(second)
  const cancelCtxFirst = await expandAndVerifyContext(
    cancelFirst,
    cancelTitle,
    'edit',
    'next-inline-interactions-refresh'
  )
  const cancelCtxSecond = await expandAndVerifyContext(cancelSecond, cancelTitle, 'edit')
  expect(cancelCtxSecond).toEqual(cancelCtxFirst)
  expect(cancelCtxFirst.userTurnId).not.toBe(allowCtxFirst.userTurnId)

  const firstReject = cancelFirst.getByTestId('next-interaction-reject')
  await expect(firstReject).toBeEnabled(wait)
  await firstReject.click()
  await assertInlineResolved(cancelFirst)

  await cancelSecond
    .locator('input[data-testid="next-interaction-option"][value="allow-once"]')
    .check()
  const secondSubmit = cancelSecond.getByTestId('next-interaction-submit')
  await expect(secondSubmit).toBeEnabled(wait)
  await secondSubmit.click()
  await assertStaleReplayRejected(cancelSecond)

  await closeInteractions(second)
  await expect(cancelFirst).toHaveCount(0, wait)

  await waitForOutcome(first, 'Permission outcome: cancelled')
  await waitForOutcome(second, 'Permission outcome: cancelled')

  // 3. Normal chat continues cleanly after both permission flows.
  const chatMarker = `after-perm-${randomUUID().slice(0, 8)}`
  await sendPrompt(first, `[MARK:${chatMarker}] [SCRIPTED:REPLY:${chatMarker}]`)
  await waitForOutcome(first, chatMarker)
  await waitForOutcome(second, chatMarker)
  // The tail is a rolling 24-row page. Check the three results, including
  // ordering and non-duplication, even after older rows have been evicted.
  const outcomes = ['Permission outcome: allow-once', 'Permission outcome: cancelled', chatMarker]
  for (const page of [first, second]) {
    const messages = assistantMessages(page)
    for (const outcome of outcomes) {
      await expect(messages.filter({ hasText: outcome })).toHaveCount(1, wait)
    }
    await expect
      .poll(async () => (await messages.allTextContents()).slice(-3), wait)
      .toEqual(outcomes.map((text) => expect.stringContaining(text)))
  }
  await expect(first.getByTestId('next-stop')).toHaveCount(0, wait)
}
