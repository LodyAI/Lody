import { verifyNextAssets } from './next-assets'
import { randomUUID } from 'node:crypto'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, type Page } from '../../../e2e/node_modules/@playwright/test'

const WAIT_TIMEOUT_MS = 25_000
const CHUNKED_TEXT_BYTES = 40 * 1024 // > 32 KiB (two 32 KiB chunks)
const SOLO_FILE_BYTES = 36 * 1024 // > 32 KiB (two 32 KiB chunks)

function makeSizedText(marker: string, totalBytes: number): Buffer {
  const header = `${marker}\n`
  const unit = '0123456789abcdef'
  const remaining = totalBytes - Buffer.byteLength(header, 'utf8')
  const body = unit.repeat(Math.ceil(remaining / unit.length)).slice(0, remaining)
  const buf = Buffer.from(header + body, 'utf8')
  expect(buf.byteLength).toBe(totalBytes)
  return buf
}

/**
 * Exercises real chunked (> 32 KiB) attachment uploads and normal `next-send`
 * submission in the `empty` workspace after the first text turn has completed:
 * 1. Text + >32 KiB file sent through `next-send`, persisted once with reply.
 * 2. Pure attachment-only >32 KiB file sent with empty text through `next-send`.
 *
 * Uses no sleeps, no permission short-circuits, and cleans up synthetic files.
 */
export async function verifyAttachments(page: Page, tmpRoot: string): Promise<void> {
  const tag = randomUUID().slice(0, 8)
  const attachDir = join(tmpRoot, `next-attach-${tag}`)
  const chunkedName = `chunked-${tag}.txt`
  const chunkedPath = join(attachDir, chunkedName)
  const soloName = `solo-${tag}.txt`
  const soloPath = join(attachDir, soloName)
  const prompt = `[MARK:attach-${tag}]`

  const input = page.getByTestId('next-input')
  const sendBtn = page.getByTestId('next-send')
  const fileInput = page.getByTestId('next-attach-file-input')
  const draftPanel = page.getByTestId('next-attach-draft')
  const attachError = page.getByTestId('next-attach-error')
  const allMessages = page.getByTestId('next-message')
  const userMessages = page.locator('[data-testid="next-message"][data-role="user"]')
  const assistantMessages = page.locator('[data-testid="next-message"][data-role="assistant"]')

  await expect(page.getByTestId('next-connection')).toHaveAttribute('data-state', 'connected', {
    timeout: WAIT_TIMEOUT_MS
  })
  await expect(page.getByTestId('next-attach')).toBeVisible({ timeout: WAIT_TIMEOUT_MS })
  const baseTotal = await allMessages.count()
  const baseUser = await userMessages.count()
  const baseAssistant = await assistantMessages.count()
  expect(baseTotal).toBeGreaterThanOrEqual(2)

  await mkdir(attachDir, { recursive: true })
  try {
    await writeFile(chunkedPath, makeSizedText(`attach-text-${tag}`, CHUNKED_TEXT_BYTES))
    await writeFile(soloPath, makeSizedText(`attach-solo-${tag}`, SOLO_FILE_BYTES))

    // 1. Text + >32 KiB chunked file via the regular next-send button.
    await input.fill(prompt)
    await fileInput.setInputFiles(chunkedPath)
    await expect(page.getByTestId('next-attach-item')).toContainText(chunkedName, {
      timeout: WAIT_TIMEOUT_MS
    })
    await expect(attachError).toHaveCount(0)
    await expect(sendBtn).toBeEnabled({ timeout: WAIT_TIMEOUT_MS })
    await sendBtn.click()

    await expect(input).toHaveValue('', { timeout: WAIT_TIMEOUT_MS })
    await expect(draftPanel).toHaveCount(0, { timeout: WAIT_TIMEOUT_MS })
    await expect(attachError).toHaveCount(0)
    await expect(userMessages.filter({ hasText: prompt })).toHaveCount(1, {
      timeout: WAIT_TIMEOUT_MS
    })
    await expect(userMessages.filter({ hasText: chunkedName })).toHaveCount(1, {
      timeout: WAIT_TIMEOUT_MS
    })
    await expect(assistantMessages.filter({ hasText: `Echo: ${prompt}` })).toHaveCount(1, {
      timeout: WAIT_TIMEOUT_MS
    })
    await expect(allMessages).toHaveCount(baseTotal + 2, { timeout: WAIT_TIMEOUT_MS })
    await expect(userMessages).toHaveCount(baseUser + 1)
    await expect(assistantMessages).toHaveCount(baseAssistant + 1)
    await verifyNextAssets(page, {
      name: chunkedName,
      text: makeSizedText(`attach-text-${tag}`, CHUNKED_TEXT_BYTES).toString('utf8')
    })

    // 2. Pure attachment-only >32 KiB file with empty text via the same next-send button.
    await expect(input).toHaveValue('')
    await fileInput.setInputFiles(soloPath)
    await expect(page.getByTestId('next-attach-item')).toContainText(soloName, {
      timeout: WAIT_TIMEOUT_MS
    })
    await expect(attachError).toHaveCount(0)
    await expect(sendBtn).toBeEnabled({ timeout: WAIT_TIMEOUT_MS })
    await sendBtn.click()

    await expect(input).toHaveValue('', { timeout: WAIT_TIMEOUT_MS })
    await expect(draftPanel).toHaveCount(0, { timeout: WAIT_TIMEOUT_MS })
    await expect(attachError).toHaveCount(0)
    await expect(userMessages.filter({ hasText: soloName })).toHaveCount(1, {
      timeout: WAIT_TIMEOUT_MS
    })
    await expect(assistantMessages).toHaveCount(baseAssistant + 2, { timeout: WAIT_TIMEOUT_MS })
    await expect(userMessages).toHaveCount(baseUser + 2, { timeout: WAIT_TIMEOUT_MS })
    await expect(allMessages).toHaveCount(baseTotal + 4, { timeout: WAIT_TIMEOUT_MS })
  } finally {
    await rm(attachDir, { recursive: true, force: true }).catch(() => {})
  }
}
