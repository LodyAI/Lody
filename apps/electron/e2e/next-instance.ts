import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, type Page } from '../../../e2e/node_modules/@playwright/test'

type ReadEvents = () => Promise<{ pid: number; event: string; marker?: string }[]>
const wait = { timeout: 25000 }

async function send(page: Page, directive: string): Promise<string> {
  const marker = randomUUID()
  await expect(page.getByTestId('next-stop')).toHaveCount(0, wait)
  await page.getByTestId('next-input').fill(`[MARK:${marker}] [SCRIPTED:${directive}]`)
  await page.getByTestId('next-send').click()
  await expect(page.getByTestId('next-input')).toHaveValue('', wait)
  return marker
}

// Hold only the original acknowledgement. Both windows keep receiving live updates.
// Deliver the unchanged request and observe the real App Server reply.
async function deferAcknowledgement(page: Page) {
  return page.evaluateHandle(() => {
    const post = MessagePort.prototype.postMessage
    let id: string | undefined
    let release: (() => void) | undefined
    let result: string | undefined
    const listeners = new AbortController()
    MessagePort.prototype.postMessage = new Proxy(post, {
      apply(original, port: MessagePort, args) {
        const packet = args[0]
        const command = packet?.params?.command
        const forward = () => Reflect.apply(original, port, args)
        if (
          command?.action !== 'nextManage' ||
          command.payload?.data?.action !== 'acknowledgeFailure'
        ) {
          return forward()
        }
        MessagePort.prototype.postMessage = post
        id = command.payload.data.failedUserMsgId
        port.addEventListener(
          'message',
          ({ data }) => {
            if (data?.type !== 'rpc-response' || data.id !== packet.id) return
            listeners.abort()
            result = data.result?.reply?.data?.error ?? 'unexpected reply'
          },
          { signal: listeners.signal }
        )
        release = forward
      }
    })
    return {
      id: () => id,
      release: () => release?.(),
      result: () => result,
      restore: () => {
        listeners.abort()
        MessagePort.prototype.postMessage = post
      }
    }
  })
}

async function verifyFailures(first: Page, second: Page, events: ReadEvents, retiredPid: number) {
  const banner = first.getByTestId('next-failure-banner')
  const peer = second.getByTestId('next-failure-banner')
  const crash = async (previousPid: number) => {
    const marker = await send(second, 'CRASH')
    const crashes = async () =>
      (await events()).filter((e) => e.event === 'process-crash' && e.marker === marker)
    await expect.poll(crashes, wait).toHaveLength(1)
    const proc = (await crashes())[0]!
    expect(proc.pid).not.toBe(previousPid)
    await expect(second.getByTestId('next-stop')).toHaveCount(0, wait)
    return proc.pid
  }

  const firstPid = await crash(retiredPid)
  await expect(banner).toHaveAttribute('data-failed-id', /.+/, wait)
  const oldId = (await banner.getAttribute('data-failed-id'))!
  await expect(peer).toHaveAttribute('data-failed-id', oldId, wait)
  const delayed = await deferAcknowledgement(first)
  try {
    await first.getByTestId('next-failure-ack').click()
    await expect.poll(() => delayed.evaluate((gate) => gate.id()), wait).toBe(oldId)
    await expect(banner).toHaveCount(0)
    await expect(peer).toHaveAttribute('data-failed-id', oldId)
    await crash(firstPid)
    await expect(peer).not.toHaveAttribute('data-failed-id', oldId, wait)
    await expect(peer).toHaveAttribute('data-failed-id', /.+/, wait)
    const newId = (await peer.getAttribute('data-failed-id'))!
    expect(newId).not.toBe(oldId)
    await expect(banner).toHaveAttribute('data-failed-id', newId, wait)
    await delayed.evaluate((gate) => gate.release())
    await expect.poll(() => delayed.evaluate((gate) => gate.result()), wait).toBe('stale')
    for (const row of [banner, peer]) await expect(row).toHaveAttribute('data-failed-id', newId)
  } finally {
    await delayed.evaluate((gate) => gate.restore())
    await delayed.dispose()
  }

  await second.getByTestId('next-failure-ack').click()
  await expect(peer).toHaveCount(0)
  await expect(banner).toHaveCount(0, wait)
}

export async function verifyNextInstance(
  first: Page,
  second: Page,
  root: string,
  events: ReadEvents
) {
  const terminate = first.getByTestId('next-terminate')
  const submit = first.getByTestId('next-terminate-submit')
  const dismiss = first.getByTestId('next-terminate-cancel')
  const confirm = first.getByTestId('next-terminate-confirm')
  const hold = async () => {
    const barrier = join(root, 'hold-' + randomUUID())
    const marker = await send(second, 'HOLD:' + barrier)
    await expect.poll(() => existsSync(join(barrier, 'entered')), wait).toBe(true)
    for (const page of [first, second])
      await expect(page.getByTestId('next-stop')).toBeEnabled(wait)
    const start = (await events()).find((e) => e.event === 'prompt-start' && e.marker === marker)
    expect(start).toBeDefined()
    return { marker, barrier, pid: start!.pid }
  }

  // Keep the first confirmation open while the same agent takes a new turn.
  const old = await hold()
  await terminate.click()
  await expect(submit).toBeEnabled(wait)
  await writeFile(join(old.barrier, 'release'), 'completed normally')
  for (const page of [first, second])
    await expect(page.getByTestId('next-stop')).toHaveCount(0, wait)
  const active = await hold()
  expect(active.pid).toBe(old.pid)
  await submit.click()
  await expect(first.getByTestId('next-terminate-error')).toContainText(/changed|已变化/, wait)
  await expect(second.getByTestId('next-stop')).toBeEnabled()
  const before = await events()
  expect(before.some((e) => e.event === 'session-cancel' && e.pid === active.pid)).toBe(false)
  expect(before.some((e) => e.event === 'prompt-end' && e.marker === active.marker)).toBe(false)
  await dismiss.click()

  await terminate.click()
  await submit.click()
  await expect(confirm).toHaveCount(0)
  await expect(terminate).toBeEnabled(wait)
  await expect(confirm).toHaveCount(0)
  for (const page of [first, second])
    await expect(page.getByTestId('next-stop')).toHaveCount(0, wait)
  await expect
    .poll(
      async () =>
        (await events()).some((e) => e.event === 'session-cancel' && e.pid === active.pid),
      wait
    )
    .toBe(true)
  expect(existsSync(join(active.barrier, 'release'))).toBe(false)
  await terminate.click()
  await expect(confirm).toHaveAttribute('data-phase', 'confirm', wait)
  await expect(submit).toHaveCount(0)
  await dismiss.click()

  await verifyFailures(first, second, events, active.pid)
  const text = 'recovered-' + randomUUID()
  const finalMarker = await send(first, 'REPLY:' + text)
  await expect(
    second.locator('[data-testid="next-message"][data-role="assistant"]').last()
  ).toContainText(text, wait)
  const started = (await events()).filter(
    (e) => e.event === 'prompt-start' && e.marker === finalMarker
  )
  expect(started).toHaveLength(1)
  expect(started[0]!.pid).not.toBe(active.pid)
}
