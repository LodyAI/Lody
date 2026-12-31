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
 * 3. Drag-and-drop synthetic text file onto `next-input` via real `DataTransfer`:
 *    keeps draft, stages removable item without auto-submit, and cleans up.
 * 4. Lost/unconfirmed `begin` acknowledgement keeps the original `inputId` draft;
 *    `Resume` checks `status` first, uploads with that same `inputId` without
 *    replaying `begin` or submitting, then cancels cleanly.
 * 5. Mixed synthetic paste (plain text + 9 files > MAX_ATTACHMENTS) without OS
 *    clipboard keeps the existing draft, surfaces the rejection reason, stages
 *    or sends nothing, and verifies text default paste is not prevented.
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

    // 3. Drag-and-drop onto `next-input` stages a removable file without losing draft or submitting.
    const dropName = `drop-${tag}.txt`
    const dropContent = `dropped-synthetic-${tag}\n`
    const dropDraft = `drop-draft-${tag}`
    await input.fill(dropDraft)
    const dropEvents = await input.evaluate(
      (el, payload) => {
        const dt = new DataTransfer()
        dt.items.add(new File([payload.content], payload.name, { type: 'text/plain' }))
        const dragOver = new DragEvent('dragover', {
          bubbles: true,
          cancelable: true,
          dataTransfer: dt
        })
        el.dispatchEvent(dragOver)
        const drop = new DragEvent('drop', {
          bubbles: true,
          cancelable: true,
          dataTransfer: dt
        })
        el.dispatchEvent(drop)
        return {
          dragOverPrevented: dragOver.defaultPrevented,
          dropPrevented: drop.defaultPrevented
        }
      },
      { name: dropName, content: dropContent }
    )
    expect(dropEvents).toEqual({ dragOverPrevented: true, dropPrevented: true })

    const dropItem = page.getByTestId('next-attach-item').filter({ hasText: dropName })
    await expect(dropItem).toHaveCount(1, { timeout: WAIT_TIMEOUT_MS })
    await expect(input).toHaveValue(dropDraft)
    await expect(attachError).toHaveCount(0)
    await expect(draftPanel).toHaveCount(0)
    await expect(allMessages).toHaveCount(baseTotal + 4)
    await expect(userMessages).toHaveCount(baseUser + 2)
    await expect(assistantMessages).toHaveCount(baseAssistant + 2)

    await dropItem.getByTestId('next-attach-remove').click()
    await expect(page.getByTestId('next-attach-item')).toHaveCount(0)
    await expect(input).toHaveValue(dropDraft)
    await expect(attachError).toHaveCount(0)
    await expect(allMessages).toHaveCount(baseTotal + 4)
    await expect(userMessages).toHaveCount(baseUser + 2)
    await expect(assistantMessages).toHaveCount(baseAssistant + 2)
    await input.fill('')

    // 4. Same-frame upload + send with non-empty text and indeterminate `begin` reply:
    // verify real `begin` succeeded before rewriting to `unconfirmed`, no bare text
    // `input/submit` escapes, Resume verifies `status` then uploads with the same
    // `inputId` (no extra `begin` or send), and Cancel cleans up the draft.
    const beginLostName = `begin-lost-${tag}.txt`
    const beginLostPath = join(attachDir, beginLostName)
    const beginLostText = `begin-lost-draft-${tag}`
    await writeFile(beginLostPath, makeSizedText(`begin-lost-${tag}`, 1024))
    try {
      await input.fill(beginLostText)
      await fileInput.setInputFiles(beginLostPath)
      await expect(page.getByTestId('next-attach-item')).toContainText(beginLostName, {
        timeout: WAIT_TIMEOUT_MS
      })
      await expect(page.getByTestId('next-attach-upload')).toBeEnabled({ timeout: WAIT_TIMEOUT_MS })
      await expect(sendBtn).toBeEnabled({ timeout: WAIT_TIMEOUT_MS })

      await page.evaluate(() => {
        const send = MessagePort.prototype.postMessage
        const trace: Array<{ action: string; inputId: string | null }> = []
        let submits = 0
        let sawBeginSuccess = false
        let injected = false
        let patchedPort: MessagePort | null = null
        let origOnMessage: MessagePort['onmessage'] = null
        let patchedOnMessage: MessagePort['onmessage'] = null
        const unpatchPort = () => {
          if (patchedPort && patchedOnMessage && patchedPort.onmessage === patchedOnMessage) {
            patchedPort.onmessage = origOnMessage
          }
          patchedPort = null
          patchedOnMessage = null
        }
        const wrapped: typeof send = function (
          this: MessagePort,
          ...args: Parameters<typeof send>
        ) {
          const packet = args[0]
          const cmd = packet?.params?.command
          const data = cmd?.payload?.data
          if (cmd?.action === 'nextAttachments' && typeof data?.action === 'string') {
            trace.push({
              action: data.action,
              inputId: typeof data.inputId === 'string' ? data.inputId : null
            })
            if (!injected && data.action === 'begin') {
              injected = true
              const targetId = packet.id
              patchedPort = this
              origOnMessage = this.onmessage
              patchedOnMessage = (event) => {
                const payload = event.data
                if (payload?.type === 'rpc-response' && payload.id === targetId) {
                  const prev = origOnMessage
                  unpatchPort()
                  const inner = payload.result?.reply?.data
                  sawBeginSuccess =
                    payload.error === undefined &&
                    inner?.error === undefined &&
                    'value' in (inner ?? {})
                  const out: Record<string, unknown> = {
                    type: 'rpc-response',
                    id: payload.id,
                    result: { reply: { data: { error: 'unconfirmed' } } }
                  }
                  if (typeof payload.creditBytes === 'number') out.creditBytes = payload.creditBytes
                  if (typeof payload.creditEpoch === 'number') out.creditEpoch = payload.creditEpoch
                  document.documentElement.dataset.attachBeginRewritten = String(sawBeginSuccess)
                  prev?.call(this, { data: sawBeginSuccess ? out : payload } as MessageEvent)
                  return
                }
                origOnMessage?.call(this, event)
              }
              this.onmessage = patchedOnMessage
            }
          } else if (cmd?.action === 'nextCall' && data?.method === 'input/submit') {
            submits += 1
          }
          return send.apply(this, args)
        }
        Reflect.set(window, '__attachBeginProbe', {
          read: () => ({ trace: [...trace], submits, sawBeginSuccess }),
          restore: () => {
            if (MessagePort.prototype.postMessage === wrapped)
              MessagePort.prototype.postMessage = send
            unpatchPort()
            Reflect.deleteProperty(window, '__attachBeginProbe')
          }
        })
        MessagePort.prototype.postMessage = wrapped
      })

      await page.evaluate(() => {
        const upload = document.querySelector<HTMLButtonElement>(
          '[data-testid="next-attach-upload"]'
        )
        const submit = document.querySelector<HTMLButtonElement>('[data-testid="next-send"]')
        if (!upload || !submit) throw new Error('missing upload or send button')
        upload.click()
        submit.click()
      })
      await expect(page.locator('html')).toHaveAttribute('data-attach-begin-rewritten', 'true', {
        timeout: WAIT_TIMEOUT_MS
      })
      await expect(attachError).toBeVisible({ timeout: WAIT_TIMEOUT_MS })
      await expect(draftPanel).toBeVisible({ timeout: WAIT_TIMEOUT_MS })
      await expect(page.getByTestId('next-attach-resume')).toBeEnabled({ timeout: WAIT_TIMEOUT_MS })

      const readProbe = () =>
        page.evaluate(() => {
          const p = Reflect.get(window, '__attachBeginProbe') as
            | {
                read: () => {
                  trace: Array<{ action: string; inputId: string | null }>
                  submits: number
                  sawBeginSuccess: boolean
                }
              }
            | undefined
          return p?.read() ?? { trace: [], submits: -1, sawBeginSuccess: false }
        })
      const afterBegin = await readProbe()
      expect(afterBegin.sawBeginSuccess).toBe(true)
      expect(afterBegin.submits).toBe(0)
      const beginCalls = afterBegin.trace.filter((r) => r.action === 'begin')
      expect(beginCalls).toHaveLength(1)
      const originalInputId = beginCalls[0]!.inputId
      expect(originalInputId).toBeTruthy()

      const savedToggle = page.getByTestId('next-attach-saved-toggle')
      await savedToggle.click()
      await expect(
        page.locator(`[data-testid="next-attach-saved-item"][data-input-id="${originalInputId}"]`)
      ).toHaveCount(1, { timeout: WAIT_TIMEOUT_MS })

      await page.getByTestId('next-attach-resume').click()
      await expect(page.getByTestId('next-attach-submit')).toBeEnabled({ timeout: WAIT_TIMEOUT_MS })
      await expect(attachError).toHaveCount(0)

      const afterResume = await readProbe()
      expect(afterResume.submits).toBe(0)
      expect(afterResume.trace.filter((r) => r.action === 'begin')).toHaveLength(1)
      const resumeSlice = afterResume.trace.slice(afterBegin.trace.length)
      const statusIdx = resumeSlice.findIndex((r) => r.action === 'status')
      const chunkIdx = resumeSlice.findIndex((r) => r.action === 'chunk')
      expect(statusIdx).toBeGreaterThanOrEqual(0)
      expect(chunkIdx).toBeGreaterThan(statusIdx)
      for (const r of resumeSlice) {
        if (r.action === 'status' || r.action === 'chunk') expect(r.inputId).toBe(originalInputId)
      }

      await page.getByTestId('next-attach-cancel').click()
      await expect(draftPanel).toHaveCount(0, { timeout: WAIT_TIMEOUT_MS })
      await expect(page.getByTestId('next-attach-saved-item')).toHaveCount(0, {
        timeout: WAIT_TIMEOUT_MS
      })
      await savedToggle.click()
      await expect(allMessages).toHaveCount(baseTotal + 4)
      await expect(userMessages).toHaveCount(baseUser + 2)
      await expect(assistantMessages).toHaveCount(baseAssistant + 2)
      await input.fill('')
    } finally {
      await page
        .evaluate(() => {
          const p = Reflect.get(window, '__attachBeginProbe') as { restore: () => void } | undefined
          p?.restore()
          delete document.documentElement.dataset.attachBeginRewritten
        })
        .catch(() => {})
    }

    // 5. Mixed synthetic paste (plain text + 9 files > MAX_ATTACHMENTS=8), no OS clipboard:
    // keep draft text, show exact rejection reason, stage/send nothing, and do not swallow
    // the plain-text paste default event.
    const pasteDraft = `paste-draft-${tag}`
    const mixedText = `mixed-paste-text-${tag}`
    const excessPrefix = `paste-excess-${tag}-`
    await input.fill(pasteDraft)
    const pasteResult = await input.evaluate(
      (el, payload) => {
        const dt = new DataTransfer()
        dt.setData('text/plain', payload.mixedText)
        for (let i = 0; i < 9; i += 1) {
          dt.items.add(
            new File([`${payload.prefix}${i}\n`], `${payload.prefix}${i}.txt`, {
              type: 'text/plain'
            })
          )
        }
        const paste = new ClipboardEvent('paste', {
          bubbles: true,
          cancelable: true,
          clipboardData: dt
        })
        el.dispatchEvent(paste)
        return {
          defaultPrevented: paste.defaultPrevented,
          textData: dt.getData('text/plain'),
          fileCount: dt.files.length
        }
      },
      { mixedText, prefix: excessPrefix }
    )
    expect(pasteResult.textData).toBe(mixedText)
    expect(pasteResult.fileCount).toBe(9)
    await expect(attachError).toBeVisible({ timeout: WAIT_TIMEOUT_MS })
    await expect(attachError).toHaveText(/^(最多 8 个附件。|At most 8 attachments\.)$/)
    await expect(page.getByTestId('next-attach-item')).toHaveCount(0)
    await expect(draftPanel).toHaveCount(0)
    const valueAfterPaste = await input.inputValue()
    if (valueAfterPaste === pasteDraft) {
      // Chromium synthetic paste does not perform default insertion; verify it was not prevented.
      expect(pasteResult.defaultPrevented).toBe(false)
    } else {
      expect(valueAfterPaste).toContain(pasteDraft)
      expect(valueAfterPaste).toContain(mixedText)
    }
    await expect(allMessages).toHaveCount(baseTotal + 4)
    await expect(userMessages).toHaveCount(baseUser + 2)
    await expect(assistantMessages).toHaveCount(baseAssistant + 2)
    await expect(allMessages.filter({ hasText: excessPrefix })).toHaveCount(0)
    await input.fill('')
  } finally {
    await rm(attachDir, { recursive: true, force: true }).catch(() => {})
  }
}
