import { randomUUID } from 'node:crypto'
import { expect, type Locator, type Page } from '../../../e2e/node_modules/@playwright/test'

const WAIT_TIMEOUT_MS = 25_000

interface PickedMessage {
  locator: Locator
  id: string
  snippet: string
}

function firstLineSnippet(raw: string): string {
  const line = raw
    .split('\n')
    .map((part) => part.trim())
    .find((part) => part.length > 0)
  return (line ?? raw.trim()).slice(0, 64)
}

async function pickDistinctMessages(
  messages: Locator,
  count: number
): Promise<[PickedMessage, PickedMessage]> {
  const candidates: PickedMessage[] = []
  for (let i = count - 1; i >= 0; i--) {
    const loc = messages.nth(i)
    const id = await loc.getAttribute('data-message-id')
    if (!id) continue
    const bodyText = await loc
      .locator('.nx-message-body')
      .first()
      .textContent()
      .catch(() => '')
    const snippet = firstLineSnippet(bodyText ?? '')
    if (!snippet) continue
    candidates.push({ locator: loc, id, snippet })
    if (candidates.length >= 2 && candidates[0]!.snippet !== candidates[1]!.snippet) {
      break
    }
  }
  expect(
    candidates.length,
    'expected at least two visible messages with non-empty text for quote verification'
  ).toBeGreaterThanOrEqual(2)
  const first = candidates[0]!
  const distinct = candidates.find(
    (entry) => entry.id !== first.id && entry.snippet !== first.snippet
  )
  const second = distinct ?? candidates.find((entry) => entry.id !== first.id)!
  expect(second.id).not.toBe(first.id)
  return [second, first]
}

/**
 * Verifies one real quoted message turn on the opening chat screen:
 * 1. Re-quoting the same message deduplicates instead of duplicating chips.
 * 2. Adding a second quote and removing the first leaves only the intended quote.
 * 3. With empty text, a quote-only draft enables `next-send`.
 * 4. Sending one turn with marker text + the kept quote clears composer & chips,
 *    delivers the quote text through `append_message_quotes` to the runner reply,
 *    and persists exactly one user + one assistant message without resend.
 *
 * Preconditions:
 * - Connected Next window (`next-connection[data-state="connected"]`) with an active
 *   conversation containing at least 2 visible text messages.
 * - UI exposes `next-quote-message`, `next-quote-chip`, and `next-quote-remove`.
 * - Backend accepts `Submit.quotes`, composes prompt/spans via `append_message_quotes`,
 *   and runner replies with `Echo: <composed prompt>`.
 */
export async function verifyNextQuotes(page: Page): Promise<void> {
  const tag = randomUUID().slice(0, 8)
  const prompt = `[MARK:quote-${tag}] [SCRIPTED:INSPECT_QUOTE]`

  const input = page.getByTestId('next-input')
  const sendBtn = page.getByTestId('next-send')
  const allMessages = page.locator('[data-testid="next-message"][data-message-id]')
  const userMessages = page.locator('[data-testid="next-message"][data-role="user"]')
  const assistantMessages = page.locator('[data-testid="next-message"][data-role="assistant"]')
  const quoteChips = page.getByTestId('next-quote-chip')
  const receipt = page.getByTestId('next-receipt')

  await expect(page.getByTestId('next-shell')).toBeVisible({ timeout: WAIT_TIMEOUT_MS })
  await expect(page.getByTestId('next-connection')).toHaveAttribute('data-state', 'connected', {
    timeout: WAIT_TIMEOUT_MS
  })
  await expect(input).toBeEnabled({ timeout: WAIT_TIMEOUT_MS })
  await expect(input).toHaveValue('')
  await expect(quoteChips).toHaveCount(0)

  const baseTotal = await allMessages.count()
  const baseUser = await userMessages.count()
  const baseAssistant = await assistantMessages.count()
  expect(baseTotal).toBeGreaterThanOrEqual(2)

  const [removed, kept] = await pickDistinctMessages(allMessages, baseTotal)
  const snippetsDistinct = removed.snippet !== kept.snippet

  // 1. Clicking quote twice on the same message must deduplicate (exclusivity).
  await removed.locator.getByTestId('next-quote-message').click()
  await expect(quoteChips).toHaveCount(1, { timeout: WAIT_TIMEOUT_MS })
  await expect(quoteChips.first()).toContainText(removed.snippet)

  await removed.locator.getByTestId('next-quote-message').click()
  await expect(quoteChips).toHaveCount(1)

  // 2. Add a second quote, then remove the first so only `kept` remains.
  await kept.locator.getByTestId('next-quote-message').click()
  await expect(quoteChips).toHaveCount(2, { timeout: WAIT_TIMEOUT_MS })

  const removedChip = snippetsDistinct
    ? quoteChips.filter({ hasText: removed.snippet }).first()
    : quoteChips.first()
  await removedChip.getByTestId('next-quote-remove').click()

  await expect(quoteChips).toHaveCount(1, { timeout: WAIT_TIMEOUT_MS })
  await expect(quoteChips.first()).toContainText(kept.snippet)
  if (snippetsDistinct && !kept.snippet.includes(removed.snippet)) {
    await expect(quoteChips.first()).not.toContainText(removed.snippet)
  }

  // 3. Quote-only draft (empty composer text) must be sendable.
  await expect(input).toHaveValue('')
  await expect(sendBtn).toBeEnabled({ timeout: WAIT_TIMEOUT_MS })

  // 4. Send exactly one turn combining marker text and the kept quote.
  await input.fill(prompt)
  await sendBtn.click()

  await expect(input).toHaveValue('', { timeout: WAIT_TIMEOUT_MS })
  await expect(quoteChips).toHaveCount(0, { timeout: WAIT_TIMEOUT_MS })
  await expect(receipt).toBeHidden()

  const sentUser = userMessages.filter({ hasText: prompt })
  await expect(sentUser).toHaveCount(1, { timeout: WAIT_TIMEOUT_MS })
  await expect(sentUser.first()).toContainText(kept.snippet, { timeout: WAIT_TIMEOUT_MS })
  if (snippetsDistinct && !kept.snippet.includes(removed.snippet)) {
    await expect(sentUser.first()).not.toContainText(removed.snippet)
  }

  // Verify the quote reached `append_message_quotes` and the runner echoed it back.
  const sentReply = assistantMessages.filter({ hasText: `Received quote: > ${kept.snippet}` })
  await expect(sentReply).toHaveCount(1, { timeout: WAIT_TIMEOUT_MS })
  await expect(sentReply.first()).toContainText(kept.snippet, { timeout: WAIT_TIMEOUT_MS })
  if (snippetsDistinct && !kept.snippet.includes(removed.snippet)) {
    await expect(sentReply.first()).not.toContainText(removed.snippet)
  }

  // Ensure exactly one user + one assistant turn landed (no duplicate send / resend).
  await expect(allMessages).toHaveCount(baseTotal + 2, { timeout: WAIT_TIMEOUT_MS })
  await expect(userMessages).toHaveCount(baseUser + 1)
  await expect(assistantMessages).toHaveCount(baseAssistant + 1)
}
