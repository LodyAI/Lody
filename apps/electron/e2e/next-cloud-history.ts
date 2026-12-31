import { existsSync } from 'node:fs'
import { join } from 'node:path'
import {
  expect,
  type ElectronApplication,
  type Page
} from '../../../e2e/node_modules/@playwright/test'
import type { NextCloudFixture, NextCloudHistorySeed } from './next-cloud-fixture'

const wait = { timeout: 25000 }
const pageSize = 25
const creationPromptFor = (workspaceId: string) =>
  `next cloud first prompt [MARK:cloud-create-${workspaceId}]`

export function seedNextCloudHistory(
  fixture: Pick<NextCloudFixture, 'seed'>
): Promise<NextCloudHistorySeed> {
  return fixture.seed()
}

async function expectMessages(page: Page, expected: NextCloudHistorySeed['messages']) {
  const rows = page.getByTestId('next-cloud-message')
  await expect
    .poll(
      () =>
        rows.evaluateAll((items) =>
          items.map((row) => ({
            id: row.getAttribute('data-message-id'),
            role: row.getAttribute('data-role'),
            text: row.textContent
          }))
        ),
      wait
    )
    .toEqual(
      expected.map(({ id, role, text }) => ({
        id,
        role,
        text: (role === 'user' ? 'You' : 'Assistant') + text
      }))
    )
}

async function openHistory(page: Page, seed: NextCloudHistorySeed) {
  const row = page.getByTestId('next-cloud-session').filter({ hasText: seed.title })
  await expect(row).toHaveAttribute('data-session-id', seed.sessionId, wait)
  await expect(row).toBeEnabled()
  await row.click()
  const history = page.getByTestId('next-cloud-history')
  await expect(history).toHaveAttribute('data-session-id', seed.sessionId, wait)
  await expectMessages(page, seed.messages.slice(-pageSize))
  await expect(history).toHaveAttribute('data-history-id', /.+/)
  return history
}

// Playwright can keep document.visibilityState visible even while the
// BrowserWindow is hidden. Exercise the actual native events.
async function whileHidden(app: ElectronApplication, page: Page, run?: () => Promise<void>) {
  const win = await app.browserWindow(page)
  try {
    await win.evaluate((w) => w.hide())
    await expect.poll(() => win.evaluate((w) => w.isVisible()), wait).toBe(false)
    await expect(page.getByTestId('next-cloud-message')).toHaveCount(0, wait)
    await expect(page.getByTestId('next-cloud-session')).toHaveCount(0, wait)
    await expect(page.getByTestId('next-cloud-composer')).toHaveCount(0, wait)
    await run?.()
  } finally {
    await win.evaluate((w) => w.show()).finally(() => win.dispose())
  }
}

export async function verifyHiddenRevocation(
  app: ElectronApplication,
  page: Page,
  fixture: Pick<NextCloudFixture, 'revoke'>,
  seed: NextCloudHistorySeed
) {
  await openHistory(page, seed)
  const input = page.getByTestId('next-cloud-composer-input')
  await input.fill('unsubmitted draft')
  await whileHidden(app, page, () => fixture.revoke())
  await expect(page.getByTestId('next-cloud-status')).toHaveAttribute('data-link', 'revoked', wait)
  await expect(page.getByTestId('next-cloud-workspace')).toHaveCount(0)
  await expect(page.getByTestId('next-cloud-session')).toHaveCount(0)
  await expect(page.getByTestId('next-cloud-history')).toHaveCount(0)
  await expect(input).toHaveCount(0)
}

/** Enter from the real View sessions list. Leave the history open so callers
 * can also check scope cleanup, connection loss or a change of role. */
export async function verifyNextCloudHistory(page: Page, seed: NextCloudHistorySeed) {
  const history = await openHistory(page, seed)
  const id = await history.getAttribute('data-history-id')
  const older = history.getByRole('button', { name: 'Older', exact: true })
  const newer = history.getByRole('button', { name: 'Newer', exact: true })
  await expect(newer).toBeDisabled()
  await older.click()
  await expectMessages(page, seed.messages.slice(0, -pageSize))
  await expect(history).toHaveAttribute('data-history-id', id!)
  await expect(older).toBeDisabled()
  await newer.click()
  await expectMessages(page, seed.messages.slice(-pageSize))
  await expect(history).toHaveAttribute('data-history-id', id!)
  await expect(newer).toBeDisabled()
  await history.getByRole('button', { name: 'Close history', exact: true }).click()
  await expect(history).toHaveCount(0)
  await expect(page.getByTestId('next-cloud-message')).toHaveCount(0)
  await openHistory(page, seed)
  await expect(history).not.toHaveAttribute('data-history-id', id!)
}

// Simulate reply loss at the same transport boundary as the local Next
// journey. Forward the real command, history notifications and all lookups.
async function dropNextCloudReply(
  page: Page,
  opts: {
    op: 'inputSubmit' | 'createSubmit'
    key: 'sessionId' | 'workspaceId'
    value: string
    flag: 'cloudReplyDropped' | 'cloudCreateReplyDropped'
    captureSession?: boolean
  }
) {
  await page.evaluate((cfg) => {
    const post = MessagePort.prototype.postMessage
    MessagePort.prototype.postMessage = function (
      this: MessagePort,
      ...args: Parameters<typeof post>
    ) {
      const packet = args[0]
      const command = packet?.params?.command
      if (
        command?.action === 'nextCloud' &&
        command.payload?.op === cfg.op &&
        command.payload[cfg.key] === cfg.value
      ) {
        if (cfg.captureSession) {
          document.documentElement.dataset.cloudCreatedSessionId = String(
            command.payload.sessionId ?? ''
          )
        }
        MessagePort.prototype.postMessage = post
        const receive = this.onmessage
        const requestId = packet.id
        const restoreOnMessage = () => {
          this.onmessage = receive
        }
        this.onmessage = (event) => {
          let isTarget = false
          try {
            isTarget = event.data?.type === 'rpc-response' && event.data.id === requestId
          } catch {
            restoreOnMessage()
            throw new Error('Malformed bridge reply during fault injection')
          }
          if (isTarget) {
            try {
              document.documentElement.dataset[cfg.flag] = 'true'
            } finally {
              restoreOnMessage()
            }
            return
          }
          receive?.call(this, event)
        }
        try {
          return post.apply(this, args)
        } catch (error) {
          restoreOnMessage()
          throw error
        }
      }
      return post.apply(this, args)
    }
  }, opts)
}

function loseSubmitReply(page: Page, sessionId: string) {
  return dropNextCloudReply(page, {
    op: 'inputSubmit',
    key: 'sessionId',
    value: sessionId,
    flag: 'cloudReplyDropped'
  })
}

async function submitOnce(page: Page, seed: NextCloudHistorySeed, prompt: string) {
  const composer = page.getByTestId('next-cloud-composer')
  await expect(composer).toHaveAttribute('data-session-id', seed.sessionId, wait)
  const input = composer.getByTestId('next-cloud-composer-input')
  const send = composer.getByTestId('next-cloud-send')
  await expect(input).toHaveValue('')
  await expect(send).toBeDisabled()
  await input.fill(prompt)
  await expect(send).toBeEnabled(wait)
  await send.click()
}

async function verifyDelivery(
  page: Page,
  fixture: Pick<NextCloudFixture, 'observe'>,
  before: NextCloudHistorySeed,
  phase: 'sent' | 'stopped',
  prompt: string,
  response: string,
  app?: ElectronApplication
) {
  // Only the executor knows the actual message IDs. It independently checks
  // one ACP execution and the final Roost state, without replaying the input.
  const observed = await fixture.observe(phase)
  expect(observed.workspaceId).toBe(before.workspaceId)
  expect(observed.sessionId).toBe(before.sessionId)
  expect(observed.messages.slice(0, -2)).toEqual(before.messages)
  expect(observed.messages.at(-2)).toMatchObject({ role: 'user', text: prompt })
  expect(observed.messages.at(-1)).toMatchObject({ role: 'assistant', text: response })
  await expectMessages(page, observed.messages.slice(-pageSize))

  // The write can invalidate its own history generation before returning a
  // receipt. Only check the pending ticket. Never press Send a second time.
  const input = page.getByTestId('next-cloud-composer-input')
  const check = page.getByTestId('next-cloud-receipt-check')
  if (phase === 'sent') {
    await expect(page.locator('html')).toHaveAttribute('data-cloud-reply-dropped', 'true', wait)
    await expect(check).toBeVisible(wait)
    if (app) {
      const history = page.getByTestId('next-cloud-history')
      const beforeHide = await history.getAttribute('data-history-id')
      await whileHidden(app, page)
      await expectMessages(page, observed.messages.slice(-pageSize))
      await expect(history).not.toHaveAttribute('data-history-id', beforeHide!, wait)
      await expect(check).toBeVisible(wait)
    }
  } else {
    await expect
      .poll(async () => (await check.isVisible()) || (await input.inputValue()) === '', wait)
      .toBe(true)
  }
  if (phase === 'sent' || (await check.isVisible())) {
    await expect(input).toHaveValue(prompt)
    await expect(page.getByTestId('next-cloud-send')).toBeDisabled()
    await expect(check).toBeEnabled(wait)
    await check.click()
  }
  await expect(input).toHaveValue('', wait)
  await expect(check).toHaveCount(0)
  await expectMessages(page, observed.messages.slice(-pageSize))

  const history = page.getByTestId('next-cloud-history')
  const id = await history.getAttribute('data-history-id')
  await history.getByRole('button', { name: 'Close history', exact: true }).click()
  await expect(history).toHaveCount(0)
  await openHistory(page, observed)
  await expect(history).not.toHaveAttribute('data-history-id', id!)
  await expect(input).toHaveValue('', wait)
  await expect(check).toHaveCount(0)
  expect(await fixture.observe(phase)).toEqual(observed)
  return observed
}

/** Send as the signed-in user, then compare live and reopened history against
 * the execution machine. Return the new tail for the next ownership check. */
export async function verifyNextCloudSend(
  page: Page,
  fixture: Pick<NextCloudFixture, 'observe'>,
  seed: NextCloudHistorySeed,
  app: ElectronApplication
) {
  const reply = 'Delivered once ' + seed.sessionId.slice(0, 8)
  const prompt = `Cloud message [MARK:cloud-sent-${seed.sessionId}] [SCRIPTED:REPLY:${reply}]`
  await loseSubmitReply(page, seed.sessionId)
  await submitOnce(page, seed, prompt)
  return verifyDelivery(page, fixture, seed, 'sent', prompt, reply, app)
}

/** Start a distinct active turn and cancel through the real remote machine
 * control. The scripted agent cannot finish normally without a release file. */
export async function verifyNextCloudStop(
  page: Page,
  fixture: Pick<NextCloudFixture, 'box' | 'observe'>,
  sent: NextCloudHistorySeed,
  controller: Page = page
) {
  const barrier = join(fixture.box.root, 'cloud-stop-' + sent.sessionId)
  const prompt = `[MARK:cloud-stopped-${sent.sessionId}] [SCRIPTED:HOLD:${barrier}]`
  await submitOnce(page, sent, prompt)
  await expect.poll(() => existsSync(join(barrier, 'entered')), wait).toBe(true)
  const stop = controller.getByTestId('next-cloud-stop')
  await expect(stop)
    .toBeEnabled(wait)
    .catch(async (cause) => {
      // Keep only UI flags. Even this synthetic page may contain signed-in data.
      const flags = await controller
        .evaluate(() => {
          const find = (id: string) => document.querySelector(`[data-testid="next-cloud-${id}"]`)
          return {
            connected: find('status')?.getAttribute('data-link') === 'connected',
            history: !!find('history'),
            composer: !!find('composer'),
            pending: !!find('composer')?.hasAttribute('data-pending-state'),
            refresh: !!find('state-refresh'),
            stop: !!find('stop'),
            alert: !!document.querySelector('[role="alert"]')
          }
        })
        .catch(() => null)
      throw new Error('Active turn stop unavailable ' + JSON.stringify(flags), { cause })
    })
  await stop.click()
  const stopped = await verifyDelivery(page, fixture, sent, 'stopped', prompt, 'Hold started.')
  expect(existsSync(join(barrier, 'release'))).toBe(false)
  await expect(stop).toHaveCount(0)
  return stopped
}

/** Two independent renderer ports on one verified host. Each reads its own
 * directory and opens the workspace through the product controls. */
export async function verifyNextCloudWindows(
  app: ElectronApplication,
  first: Page,
  fixture: NextCloudFixture,
  seed: NextCloudHistorySeed
) {
  const history = await openHistory(first, seed)
  const initial = await history.getAttribute('data-history-id')
  const draft = first.getByTestId('next-cloud-composer-input')
  const privateText = 'First window only'
  await draft.fill(privateText)
  await history.getByRole('button', { name: 'Older', exact: true }).click()
  await expectMessages(first, seed.messages.slice(0, -pageSize))
  const [second] = await Promise.all([
    app.waitForEvent('window', wait),
    first.getByTestId('next-cloud-new-window').click()
  ])
  const openSecond = async () => {
    await expect(second.getByTestId('next-cloud-status')).toHaveAttribute(
      'data-account',
      'verified',
      wait
    )
    const workspace = second.locator(
      `[data-testid="next-cloud-workspace"][data-workspace-id="${seed.workspaceId}"]`
    )
    // Never force a fresh login-wide catalog just to attach another reader.
    await expect(workspace).toBeVisible(wait)
    await expect(workspace).not.toHaveAttribute('aria-current', 'true')
    await workspace.click()
    await second.getByRole('button', { name: 'Verify access' }).click()
    await second.getByRole('button', { name: 'View sessions' }).click()
    const other = await openHistory(second, seed)
    await expect(other).not.toHaveAttribute('data-history-id', initial!)
    await expect(second.getByTestId('next-cloud-composer-input')).toHaveValue('')
    await expect(history).toHaveAttribute('data-history-id', initial!)
    await expectMessages(first, seed.messages.slice(0, -pageSize))
    await expect(draft).toHaveValue(privateText)
    return other.getAttribute('data-history-id')
  }

  const previous = await openSecond()
  await second.reload()
  expect(await openSecond()).not.toBe(previous)
  await history.getByRole('button', { name: 'Newer', exact: true }).click()
  await expectMessages(first, seed.messages.slice(-pageSize))

  const sent = await verifyNextCloudSend(second, fixture, seed, app)
  await expectMessages(first, sent.messages.slice(-pageSize))
  await expect(draft).toHaveValue(privateText)
  await expect(first.getByTestId('next-cloud-receipt-check')).toHaveCount(0)
  // Stop the remote turn from the observing window. Its draft must not be sent.
  const stopped = await verifyNextCloudStop(second, fixture, sent, first)
  await expectMessages(first, stopped.messages.slice(-pageSize))
  await expect(draft).toHaveValue(privateText)

  await history.getByRole('button', { name: 'Close history' }).click()
  await expect(history).toHaveCount(0)
  const created = await verifyNextCloudCreate(second, fixture, stopped)
  const newRow = first.locator(
    `[data-testid="next-cloud-session"][data-session-id="${created.sessionId}"]`
  )
  await expect(newRow).toBeVisible(wait)
  await openHistory(first, stopped)
  await expect(draft).toHaveValue(privateText)
  await expectMessages(second, created.messages)
  await fixture.revoke()
  for (const page of [first, second]) {
    await expect(page.getByTestId('next-cloud-status')).toHaveAttribute(
      'data-link',
      'revoked',
      wait
    )
    for (const id of ['workspace', 'session', 'history', 'message', 'composer', 'new-window']) {
      await expect(page.getByTestId('next-cloud-' + id)).toHaveCount(0)
    }
  }
  return second
}

/** Create a new ordinary cloud session through CloudCreate, drop only the
 * createSubmit reply, verify receipt lookup (no resend), independently confirm
 * a single ACP + Roost execution via the runner, and leave the new history open. */
export async function verifyNextCloudCreate(
  page: Page,
  fixture: Pick<NextCloudFixture, 'observeCreation'>,
  previous: NextCloudHistorySeed
) {
  const creationPrompt = creationPromptFor(previous.workspaceId)
  const history = page.getByTestId('next-cloud-history')
  if (await history.isVisible()) {
    await history.getByRole('button', { name: 'Close history', exact: true }).click()
    await expect(history).toHaveCount(0)
  }

  await page.getByTestId('next-cloud-create-toggle').click()
  const form = page.getByTestId('next-cloud-create')
  await expect(form).toBeVisible(wait)
  await expect(form).toHaveAttribute('data-workspace-id', previous.workspaceId)

  const option = form.getByTestId('next-cloud-create-option').first()
  await expect(option).toBeVisible(wait)
  if ((await option.getAttribute('aria-pressed')) !== 'true') {
    await option.click()
  }
  await expect(option).toHaveAttribute('aria-pressed', 'true')

  const input = form.getByTestId('next-cloud-create-input')
  const submit = form.getByTestId('next-cloud-create-submit')
  await expect(input).toHaveValue('')
  await expect(submit).toBeDisabled()
  await input.fill(creationPrompt)
  await expect(submit).toBeEnabled(wait)

  await dropNextCloudReply(page, {
    op: 'createSubmit',
    key: 'workspaceId',
    value: previous.workspaceId,
    flag: 'cloudCreateReplyDropped',
    captureSession: true
  })
  await submit.click()

  await expect(page.locator('html')).toHaveAttribute(
    'data-cloud-create-reply-dropped',
    'true',
    wait
  )
  const createdSessionId = await page.evaluate(
    () => document.documentElement.dataset.cloudCreatedSessionId ?? ''
  )
  expect(createdSessionId).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
  )
  expect(createdSessionId).not.toBe(previous.sessionId)

  // Dropped reply keeps the original draft locked to receipt verification only.
  const check = form.getByTestId('next-cloud-create-receipt-check')
  await expect(input).toHaveValue(creationPrompt)
  await expect(submit).toBeDisabled()
  await expect(check).toBeEnabled(wait)
  await check.click()
  // Accepting the create receipt clears the in-memory draft/ticket, closes
  // CloudCreate, and opens the newly created session's history directly.
  await expect(form).toHaveCount(0, wait)
  await expect(check).toHaveCount(0)

  // Independently confirm single ACP execution and Roost state through the runner.
  const created = await fixture.observeCreation(createdSessionId)
  expect(created.workspaceId).toBe(previous.workspaceId)
  expect(created.sessionId).toBe(createdSessionId)
  expect(created.messages).toHaveLength(2)
  expect(created.messages[0]).toMatchObject({ role: 'user', text: creationPrompt })
  expect(created.messages[1]).toMatchObject({ role: 'assistant', text: `Echo: ${creationPrompt}` })
  expect(await fixture.observeCreation(createdSessionId)).toEqual(created)

  // Verify auto-navigation opened the created session and its history.
  await expect(history).toHaveAttribute('data-session-id', createdSessionId, wait)
  await expectMessages(page, created.messages.slice(-pageSize))
  await expect(history).toHaveAttribute('data-history-id', /.+/)

  // Reopen CloudCreate to verify draft, receipt check, and banner were cleared.
  const toggle = page.getByTestId('next-cloud-create-toggle')
  await toggle.click()
  await expect(form).toBeVisible(wait)
  await expect(form).toHaveAttribute('data-workspace-id', previous.workspaceId)
  await expect(input).toHaveValue('')
  await expect(submit).toBeDisabled()
  await expect(check).toHaveCount(0)
  await expect(form.getByTestId('next-cloud-create-banner')).toHaveCount(0)
  await toggle.click()
  await expect(form).toHaveCount(0)

  // Keep the created session history open for the following revocation check.
  await expect(history).toHaveAttribute('data-session-id', createdSessionId, wait)
  await expectMessages(page, created.messages.slice(-pageSize))
  return created
}

/** Call from an open history. Transfer ownership through the isolated runner's
 * authenticated control plane. Do not help the idle reader discover the change. */
export async function verifyNextCloudRevocation(
  page: Page,
  fixture: Pick<NextCloudFixture, 'revoke'>,
  seed: NextCloudHistorySeed
) {
  const status = page.getByTestId('next-cloud-status')
  await expect(status).toHaveAttribute('data-account', 'verified')
  await expectMessages(page, seed.messages.slice(-pageSize))
  await fixture.revoke()
  await expect(status).toHaveAttribute('data-link', 'revoked', wait)
  await expect(page.getByTestId('next-cloud-workspace')).toHaveCount(0)
  await expect(page.getByTestId('next-cloud-session')).toHaveCount(0)
  await expect(page.getByTestId('next-cloud-history')).toHaveCount(0)
  await expect(page.getByTestId('next-cloud-message')).toHaveCount(0)
  await expect(page.getByText(seed.title, { exact: true })).toHaveCount(0)
  await expect(page.getByText(seed.messages.at(-1)!.text, { exact: true })).toHaveCount(0)

  // The same host account is still a member. A fresh directory may show
  // the workspace again, but a fresh role check must keep the view closed.
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await button('Reconnect').click()
  await expect(status).toHaveAttribute('data-account', 'verified', wait)
  await expect(page.getByTestId('next-cloud-workspace')).toHaveCount(0)
  await button('Load workspaces').click()
  await verifyMemberCannotOpen(page, seed.workspaceId)
}

/** Return through the old directory cursor after the active owner view lost access. */
export async function verifyPagedRevocation(
  page: Page,
  fixture: Pick<NextCloudFixture, 'revoke'>,
  seed: NextCloudHistorySeed
) {
  const sessions = page.getByTestId('next-cloud-session')
  await expect(sessions.filter({ hasText: seed.title })).toBeVisible(wait)
  const pager = page.getByTestId('next-cloud-dir-pager')
  await pager.getByRole('button', { name: 'Previous' }).click()
  await expect(pager).toHaveAttribute('data-page', '1', wait)
  await expect(sessions).toHaveCount(0)
  await fixture.revoke()
  await pager.getByRole('button', { name: 'Load more' }).click()
  await expect(pager).toHaveAttribute('data-page', '2', wait)
  await expect(sessions).toHaveCount(0)
  await expect(page.getByText(seed.title, { exact: true })).toHaveCount(0)
  await expect(page.getByTestId('next-cloud-create-toggle')).toHaveCount(0)
  await verifyMemberCannotOpen(page, seed.workspaceId)
}

async function verifyMemberCannotOpen(page: Page, workspaceId: string) {
  const status = page.getByTestId('next-cloud-status')
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const workspace = page.locator(
    `[data-testid="next-cloud-workspace"][data-workspace-id="${workspaceId}"]`
  )
  await expect(workspace).toBeVisible(wait)
  await expect(workspace).not.toHaveAttribute('aria-current', 'true')
  await workspace.click()
  await button('Verify access').click()
  await expect(button('Verify access')).toBeEnabled(wait)
  await expect(status).toHaveAttribute('data-link', 'connected')
  await expect(workspace).toHaveAttribute('aria-current', 'true')
  await expect(button('View sessions')).toBeDisabled()
  await expect(page.getByTestId('next-cloud-session')).toHaveCount(0)
  await expect(page.getByTestId('next-cloud-history')).toHaveCount(0)
  await expect(page.getByTestId('next-cloud-message')).toHaveCount(0)
}
