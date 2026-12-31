import { existsSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  expect,
  type ElectronApplication,
  type Page
} from '../../../e2e/node_modules/@playwright/test'

const WAIT = { timeout: 25000 }
const AGENT_CONFIG_ID = 'cfg-next-scripted-acp'
const PENDING_TITLE = 'Pending create check'
const COMPETING_TITLE = 'Competing window create'
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const RETRY_BUTTON_RE = /Retry create|重试创建/

interface StoredCreateFile {
  version: number
  attempt: {
    sessionId: string
    title: string
    projectId: string
    agentConfigId: string
  }
}

async function waitForReady(page: Page): Promise<void> {
  await expect(page.getByTestId('next-shell')).toBeVisible(WAIT)
  await expect(page.getByTestId('next-list')).toBeVisible(WAIT)
  await expect(page.getByTestId('next-connection')).toHaveAttribute('data-state', 'connected', WAIT)
}

async function readPendingCreateFiles(dataDir: string): Promise<StoredCreateFile[]> {
  const dir = join(dataDir, 'next-create', 'v1')
  if (!existsSync(dir)) return []
  const names = (await readdir(dir)).filter((name) => name.endsWith('.json'))
  const rows: StoredCreateFile[] = []
  for (const name of names) {
    const raw = await readFile(join(dir, name), 'utf8')
    rows.push(JSON.parse(raw) as StoredCreateFile)
  }
  return rows
}

async function openForm(page: Page): Promise<void> {
  const titleInput = page.getByTestId('next-new-title')
  if (!(await titleInput.isVisible())) {
    await page.getByTestId('next-new-session').click()
    await expect(titleInput).toBeVisible(WAIT)
  }
  await expect(page.getByTestId('next-new-project')).toBeEnabled(WAIT)
  await expect(page.getByTestId('next-new-agent')).toBeEnabled(WAIT)
}

async function fillForm(page: Page, title: string, projectId: string): Promise<void> {
  await page.getByTestId('next-new-title').fill(title)
  await page.getByTestId('next-new-project').selectOption(projectId)
  await page.getByTestId('next-new-agent').selectOption(AGENT_CONFIG_ID)
}

/**
 * Verifies real `pendingCreate` persistence (`<dataDir>/next-create/v1/`),
 * multi-window reserve conflict rejection, reload restoration without auto-resend,
 * and idempotent recovery using the original `sessionId` inside the existing `empty` fixture.
 *
 * Rewrites only the matching `nextNew` `rpc-response` id to an unmatched value so the
 * real 15s bridge timeout fires while `AppServerBridgeClient` still accounts inbound
 * credit. Restores both `postMessage` and instance `onmessage` on completion or failure.
 */
export async function verifyNextPendingCreate(
  first: Page,
  app: ElectronApplication,
  dataDir: string,
  workspaceId: string,
  projectId: string
): Promise<void> {
  expect(projectId.trim().length).toBeGreaterThan(0)
  expect(await readPendingCreateFiles(dataDir)).toEqual([])

  let second: Page | null = null
  try {
    // Open both forms and wait until `next-create` is enabled on both.
    // Because `canSubmit` gates on `pendingLoad === 'ready'`, this proves `second`
    // loaded the stale `pendingCreate = null` state before `first` reserves.
    const opened = app.waitForEvent('window')
    await first.evaluate((target) => Reflect.get(window, 'ipc').invoke('app.openWindow', target), {
      workspace: workspaceId || 'local'
    })
    second = await opened
    await waitForReady(second)

    await openForm(first)
    await openForm(second)
    await fillForm(second, COMPETING_TITLE, projectId)
    await expect(second.getByTestId('next-create')).toBeEnabled(WAIT)
    await fillForm(first, PENDING_TITLE, projectId)
    await expect(first.getByTestId('next-create')).toBeEnabled(WAIT)

    // 1. Intercept only `nextNew`'s response id so `reserveCreate` and `nextNew` reach Rust.
    await first.evaluate(() => {
      const send = MessagePort.prototype.postMessage
      let patchedPort: MessagePort | null = null
      let origOnMessage: MessagePort['onmessage'] = null
      let patchedOnMessage: MessagePort['onmessage'] = null

      const restore = () => {
        if (MessagePort.prototype.postMessage === wrappedPost) {
          MessagePort.prototype.postMessage = send
        }
        if (patchedPort && patchedOnMessage && patchedPort.onmessage === patchedOnMessage) {
          patchedPort.onmessage = origOnMessage
        }
        patchedPort = null
        patchedOnMessage = null
        Reflect.deleteProperty(window, '__restoreNextNewPort')
      }

      const wrappedPost: typeof send = function (
        this: MessagePort,
        ...args: Parameters<typeof send>
      ) {
        const packet = args[0]
        if (packet?.params?.command?.action === 'nextNew') {
          if (MessagePort.prototype.postMessage === wrappedPost) {
            MessagePort.prototype.postMessage = send
          }
          patchedPort = this
          origOnMessage = this.onmessage
          const targetId = packet.id
          patchedOnMessage = (event) => {
            const payload = event.data
            if (payload && payload.type === 'rpc-response' && payload.id === targetId) {
              const previous = origOnMessage
              restore()
              document.documentElement.dataset.createReplyDropped = 'true'
              const unmatchedId =
                typeof targetId === 'number' ? targetId + 1_000_000_000 : '__dropped_next_new__'
              // Forward with an unmatched id so `AppServerBridgeClient` ignores the RPC
              // reply (triggering the real 15s timeout) while still releasing inbound credit.
              previous?.call(this, {
                data: { ...payload, id: unmatchedId }
              } as MessageEvent)
              return
            }
            origOnMessage?.call(this, event)
          }
          this.onmessage = patchedOnMessage
        }
        return send.apply(this, args)
      }

      Reflect.set(window, '__restoreNextNewPort', restore)
      MessagePort.prototype.postMessage = wrappedPost
    })

    await first.getByTestId('next-create').click()

    await expect(first.locator('html')).toHaveAttribute('data-create-reply-dropped', 'true', WAIT)
    await expect(first.getByTestId('next-new-pending')).toBeVisible(WAIT)

    // Verify durable reservation on disk matches the exact submitted attempt.
    await expect.poll(async () => (await readPendingCreateFiles(dataDir)).length, WAIT).toBe(1)
    const [stored] = await readPendingCreateFiles(dataDir)
    expect(stored?.version).toBe(1)
    expect(stored?.attempt.title).toBe(PENDING_TITLE)
    expect(stored?.attempt.projectId).toBe(projectId)
    expect(stored?.attempt.agentConfigId).toBe(AGENT_CONFIG_ID)
    expect(stored?.attempt.sessionId).toMatch(UUID_V4_RE)
    const reservedSessionId = stored!.attempt.sessionId

    // Real `nextNew` succeeded on Rust even though its reply was dropped.
    const matchingRows = first.getByTestId('next-session').filter({ hasText: PENDING_TITLE })
    await expect(matchingRows).toHaveCount(1, WAIT)
    await expect(matchingRows).toHaveAttribute('data-session-id', reservedSessionId, WAIT)

    // 2. Multi-window duplicate: `second` submits its pre-filled competing attempt with stale state.
    await second.getByTestId('next-create').click()

    await expect(second.getByTestId('next-new-pending')).toBeVisible(WAIT)
    await expect(second.getByTestId('next-new-retry-pending')).toBeVisible(WAIT)
    await expect(second.getByTestId('next-create')).toBeDisabled(WAIT)
    await expect(
      second.getByTestId('next-session').filter({ hasText: COMPETING_TITLE })
    ).toHaveCount(0)
    const afterConflict = await readPendingCreateFiles(dataDir)
    expect(afterConflict).toHaveLength(1)
    expect(afterConflict[0]?.attempt.sessionId).toBe(reservedSessionId)

    // 3. Reload `first`: reservation restores from disk without auto-resending `nextNew`.
    await first.reload({ waitUntil: 'domcontentloaded' })
    await waitForReady(first)
    await openForm(first)
    await expect(first.getByTestId('next-new-pending')).toBeVisible(WAIT)

    // Match the reserved inputs explicitly so `pendingMatchesForm` and `pendingLoad === 'ready'`
    // converge deterministically without racing `loadDraft` against `retryOriginal.isVisible()`.
    await fillForm(first, PENDING_TITLE, projectId)
    const submitBtn = first.getByTestId('next-create')
    await expect(submitBtn).toHaveText(RETRY_BUTTON_RE, WAIT)
    await expect(submitBtn).toBeEnabled(WAIT)
    await submitBtn.click()

    await expect(first.getByTestId('next-new-pending')).toHaveCount(0, WAIT)
    await expect(first.getByTestId('next-new-title')).toHaveCount(0, WAIT)
    await expect.poll(async () => (await readPendingCreateFiles(dataDir)).length, WAIT).toBe(0)

    const finalRows = first.getByTestId('next-session').filter({ hasText: PENDING_TITLE })
    await expect(finalRows).toHaveCount(1, WAIT)
    await expect(finalRows).toHaveAttribute('data-session-id', reservedSessionId, WAIT)
    await expect(
      first.getByTestId('next-session').filter({ hasText: COMPETING_TITLE })
    ).toHaveCount(0)
  } finally {
    await first
      .evaluate(() => {
        const restore = Reflect.get(window, '__restoreNextNewPort')
        if (typeof restore === 'function') restore()
      })
      .catch(() => {})
    if (second && !second.isClosed()) {
      await second.close().catch(() => {})
    }
  }
}
