import { devNull } from 'node:os'
import {
  expect,
  type ElectronApplication,
  type Page
} from '../../../e2e/node_modules/@playwright/test'
import {
  createNextCloudFixture,
  type NextCloudFixture,
  type NextCloudFixtureOptions,
  type NextCloudHistorySeed
} from './next-cloud-fixture'
import { verifyNextCloudSend, verifyNextCloudStop } from './next-cloud-history'

interface Desktop {
  app: ElectronApplication
  page: Page
  consoleLines: string[]
  pageErrors: string[]
  reactErrors: string[]
}

interface Options extends NextCloudFixtureOptions {
  standardCloudMain: string
  nextCloudMain: string
  launchElectron(opts: {
    mainEntry: string
    profileDir: string
    consoleLogPath: string
    env: Record<string, string>
  }): Promise<Desktop>
  closeLaunched(
    desktop: Desktop | undefined,
    assertGone: NextCloudFixture['assertProcessGone']
  ): Promise<void>
}

const wait = { timeout: 30000 }

// Inspect the actual renderer boundary, including replies lost to the UI.
// Retain only operation names and a verdict. Never capture payloads or keys.
async function observeBridge(page: Page) {
  await page.evaluate(() => {
    const post = MessagePort.prototype.postMessage
    const ports = new WeakSet<MessagePort>()
    const pending = new Map<unknown, string>()
    const seen = new Set<string>()
    const pairing: string[] = []
    const pairingDiag: string[] = []
    const knownStates = new Set([
      'waiting',
      'joined',
      'approved',
      'declined',
      'withdrawn',
      'expired',
      'cancelled',
      'unknown'
    ])
    const knownOps = new Set([
      'list',
      'status',
      'reconnect',
      'open',
      'sessions',
      'close',
      'encryptedStatus',
      'encryptedOpen',
      'encryptedReceive',
      'encryptedWait',
      'pairStart',
      'pairCheck',
      'pairCancel',
      'pairInspect',
      'history',
      'historyWait',
      'historyClose',
      'inputState',
      'inputSubmit',
      'inputReceipt',
      'turnStop',
      'createOptions',
      'createSubmit',
      'createReceipt'
    ])
    const knownEncryptedStates = new Set([
      'locked',
      'ready',
      'keysPending',
      'missingBinding',
      'upgradeRequired',
      'accessLost',
      'unavailable'
    ])
    const knownLinkPhases = new Set(['connecting', 'connected', 'disconnected', 'revoked'])
    const knownAccounts = new Set(['verified', 'signedOut', 'unverified', 'unknown'])
    const knownErrors = new Set([
      'timeout',
      'unauthorized',
      'unconfirmed',
      'busy',
      'stale',
      'closed',
      'unsupported',
      'budgetTooSmall',
      'invalidRequest',
      'gap',
      'unknown'
    ])
    const safeOp = (raw: unknown): string =>
      typeof raw === 'string' && knownOps.has(raw) ? raw : 'other_op'
    const safeError = (raw: unknown): string => {
      const code = typeof raw === 'string' ? raw.trim() : ''
      return knownErrors.has(code) ? code : 'other'
    }
    const safeState = (raw: unknown): string => {
      return typeof raw === 'string' && knownStates.has(raw) ? raw : 'unexpected_state'
    }
    const safeEncryptedState = (raw: unknown): string =>
      typeof raw === 'string' && knownEncryptedStates.has(raw) ? raw : 'unexpected_state'
    const safeLink = (raw: unknown): string =>
      typeof raw === 'string' && knownLinkPhases.has(raw) ? raw : 'unexpected_link'
    const safeAccount = (raw: unknown): string =>
      typeof raw === 'string' && knownAccounts.has(raw) ? raw : 'unexpected_account'
    const revokeEvents: string[] = []
    let trackRevoke = false
    const recordRevokeEvent = (op: string, kind: string): void => {
      if (!trackRevoke) return
      revokeEvents.push(safeOp(op) + ':' + kind)
      if (revokeEvents.length > 32) revokeEvents.shift()
    }
    let attempt = ''
    let previous = ''
    let exposed = false
    const forbidden =
      /^(?:.*(?:credential|secret|kek|privateKey|pairingString|pairingCode|verificationCode|lookupId|epochKey|recoveryKey|passphrase|sessionToken|accessToken|apiKey|authToken|keyBundle|mailbox|genesisHash|ledgerHead|e2eeIntent|wrappedKey).*|token|password|deviceId|readerOwner|\$bytes)$/i
    const inspect = (value: unknown): void => {
      if (
        typeof value === 'string' &&
        /\b(?:[0-9A-HJKMNP-TV-Z]{28}|(?:[0-9A-HJKMNP-TV-Z]{4}-){6}[0-9A-HJKMNP-TV-Z]{4}|(?:[0-9A-F]{4} ){7}[0-9A-F]{4})\b/.test(
          value
        )
      ) {
        exposed = true
      }
      if (!value || typeof value !== 'object') return
      if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) exposed = true
      for (const [key, item] of Object.entries(value)) {
        if (forbidden.test(key)) exposed = true
        inspect(item)
      }
    }
    Reflect.set(document, '__cloudBoundary', () => ({
      exposed,
      seen: [...seen],
      pairing,
      pairingDiag
    }))
    Reflect.set(document, '__cloudRevokeBegin', () => {
      trackRevoke = true
      revokeEvents.length = 0
    })
    Reflect.set(document, '__cloudRevokeDiag', () => {
      const statusEl = document.querySelector('[data-testid="next-cloud-status"]')
      const encryptedEl = document.querySelector('[data-testid="next-cloud-encrypted-status"]')
      const bannerEl = document.querySelector('.nxc-banner[data-tone="error"]')
      const rawBanner = bannerEl?.textContent ?? ''
      const sep = rawBanner.lastIndexOf(':')
      const bannerCode = bannerEl ? safeError(sep >= 0 ? rawBanner.slice(sep + 1) : '') : null
      return {
        exposed,
        link: statusEl ? safeLink(statusEl.getAttribute('data-link')) : 'absent',
        account: statusEl ? safeAccount(statusEl.getAttribute('data-account')) : 'absent',
        encryptedState: encryptedEl
          ? safeEncryptedState(encryptedEl.getAttribute('data-state'))
          : 'absent',
        bannerError: bannerCode,
        inFlight: [...pending.values()].slice(0, 16).map(safeOp),
        events: [...revokeEvents]
      }
    })
    MessagePort.prototype.postMessage = function (
      this: MessagePort,
      ...args: Parameters<typeof post>
    ) {
      const packet = args[0]
      const command = packet?.params?.command
      if (command?.action === 'nextCloud') {
        inspect(command.payload)
        if (command.payload.op === 'pairCheck' || command.payload.op === 'pairCancel') {
          if (!attempt || command.payload.attemptId !== attempt) {
            exposed = true
            pairingDiag.push(command.payload.op + ':request_attempt_mismatch')
          }
        }
        pending.set(packet.id, command.payload.op)
        if (!ports.has(this)) {
          ports.add(this)
          this.addEventListener('message', ({ data }) => {
            const op = pending.get(data?.id)
            if (!op || data.type !== 'rpc-response') return
            pending.delete(data.id)
            inspect(data)
            const isPairing = ['pairStart', 'pairCancel', 'pairCheck', 'pairInspect'].includes(op)
            if (data.error !== undefined) {
              recordRevokeEvent(op, 'rpc_error')
              if (isPairing) pairingDiag.push(op + ':rpc_error')
              return
            }
            const replyData = data.result?.reply?.data
            if (replyData?.error !== undefined) {
              recordRevokeEvent(op, 'error:' + safeError(replyData.error))
              if (isPairing) pairingDiag.push(op + ':error:' + safeError(replyData.error))
              return
            }
            const result = replyData?.value
            if (result) seen.add(op)
            if (!result) {
              recordRevokeEvent(op, 'empty_reply')
            } else if (op === 'encryptedWait' || op === 'historyWait') {
              recordRevokeEvent(
                op,
                typeof result.changed === 'boolean' ? 'changed:' + String(result.changed) : 'ok'
              )
            } else if (op === 'encryptedStatus' || op === 'encryptedReceive') {
              recordRevokeEvent(op, 'state:' + safeEncryptedState(result.state))
            } else if (op === 'status') {
              recordRevokeEvent(op, 'account:' + safeAccount(result.account))
            } else {
              recordRevokeEvent(op, 'ok')
            }
            if (!['pairStart', 'pairCancel', 'pairCheck'].includes(op)) return
            if (!result) {
              pairingDiag.push(op + ':empty_reply')
              return
            }
            if (Object.keys(result).sort().join(',') !== 'attemptId,expiresAt,state,workspaceId') {
              exposed = true
              pairingDiag.push(op + ':shape_mismatch')
              return
            }
            if (!['waiting', 'withdrawn', 'joined'].includes(result.state)) {
              exposed = true
              pairingDiag.push(op + ':state:' + safeState(result.state))
              return
            }
            if (op === 'pairStart') {
              if (attempt || !result.attemptId || result.attemptId === previous) {
                exposed = true
                pairingDiag.push(op + ':attempt_mismatch')
              }
              attempt = result.attemptId
            } else if (result.attemptId !== attempt) {
              exposed = true
              pairingDiag.push(op + ':attempt_mismatch')
            }
            if (result.state === 'withdrawn' || result.state === 'joined') {
              previous = attempt
              attempt = ''
            }
            pairing.push(op + ':' + result.state)
            pairingDiag.push(op + ':ok:' + result.state)
          })
        }
      }
      return post.apply(this, args)
    } as typeof post
  })
}

const historyOps = ['encryptedStatus', 'encryptedOpen', 'history']
const turnOps = [...historyOps, 'inputSubmit', 'inputReceipt', 'turnStop']

async function verifyBoundary(
  desktop: Desktop,
  forbidden: string[],
  operations: string[] = turnOps
) {
  const result = await desktop.page.evaluate(() => Reflect.get(document, '__cloudBoundary')())
  expect(result.exposed, 'Unexpected custody or authentication material on the renderer port').toBe(
    false
  )
  for (const op of operations) {
    expect(result.seen.includes(op), 'Missing successful ' + op + ' on the renderer port').toBe(
      true
    )
  }
  const leaked = desktop.consoleLines.some(
    (line) =>
      /(?:pairingString|verificationCode|wrappedKek|plaintextKek|lody_cli_|Bearer\s+\S+)/i.test(
        line
      ) ||
      /\b(?:[0-9A-HJKMNP-TV-Z]{28}|(?:[0-9A-HJKMNP-TV-Z]{4}-){6}[0-9A-HJKMNP-TV-Z]{4}|(?:[0-9A-F]{4} ){7}[0-9A-F]{4})\b/.test(
        line
      ) ||
      forbidden.some((secret) => line.includes(secret))
  )
  expect(leaked, 'Sensitive data in renderer console').toBe(false)
  expect(desktop.reactErrors.length + desktop.pageErrors.length).toBe(0)
}

async function selectVault(page: Page, seed: NextCloudHistorySeed) {
  const status = page.getByTestId('next-cloud-status')
  await expect(status).toHaveAttribute('data-link', 'connected', wait)
  await expect(status).toHaveAttribute('data-account', 'verified', wait)
  await page.getByRole('button', { name: /Load workspaces|Refresh/ }).click()
  const vault = page.locator(
    `[data-testid="next-cloud-workspace"][data-workspace-id="${seed.workspaceId}"]`
  )
  await expect(vault).toBeVisible(wait)
  await vault.click()
  return page.getByTestId('next-cloud-encrypted-status')
}

/** Replace only the final native display. The real host still authenticates
 * the owner, validates the attempt, enforces expiry and returns the verdict.
 * A second actual app server inspects and approves the request over its own
 * authenticated connection. No pairing value is returned to Playwright. */
async function displayRequest(desktop: Desktop, seed: NextCloudHistorySeed, endpoint?: string) {
  const { page, app } = desktop
  const win = await app.browserWindow(page)
  const ownerId = await win.evaluate((w) => w.id).finally(() => win.dispose())
  await app.evaluate(
    ({ dialog }, target) => {
      const original = dialog.showMessageBox
      let shown = 0
      Reflect.set(globalThis, '__restorePairingDisplay', () => {
        dialog.showMessageBox = original
        Reflect.deleteProperty(globalThis, '__restorePairingDisplay')
        return shown === 1
      })
      dialog.showMessageBox = async (...args: unknown[]) => {
        const window = args[0] as Electron.BrowserWindow
        const prompt = args[1] as Electron.MessageBoxOptions | undefined
        if (prompt?.title !== 'Lody — Device pairing') return Reflect.apply(original, dialog, args)
        const cancel = { response: 0, checkboxChecked: false }
        const lines = prompt.detail?.split('\n') ?? []
        if (
          ++shown !== 1 ||
          window.id !== target.ownerId ||
          window.isDestroyed() ||
          lines[1] !== 'Workspace ID: ' + target.workspaceId ||
          lines[3] !== 'Pairing code:' ||
          lines[6] !== 'Verification code:' ||
          !lines[4] ||
          !lines[7] ||
          prompt.buttons?.[1] !== 'Done'
        )
          return cancel

        // On the first request the user dismisses the display without sharing
        // the code, then withdraws using the real visible Cancel button.
        if (target.endpoint) {
          const net = process.getBuiltinModule('node:net') as typeof import('node:net')
          const accepted = await new Promise<boolean>((finish) => {
            const socket = net.createConnection({ path: target.endpoint! })
            socket.setTimeout(25_000, () => socket.destroy())
            socket.once('error', () => finish(false))
            socket.once('close', () => finish(false))
            socket.once('connect', () => {
              if (window.isDestroyed() || prompt.signal?.aborted) return socket.destroy()
              socket.end(JSON.stringify({ code: lines[4], verification: lines[7] }))
            })
            let reply = ''
            socket.setEncoding('utf8')
            socket.on('data', (chunk) => {
              reply += chunk
            })
            socket.once('end', () => finish(reply === 'ok'))
          })
          if (!accepted) return cancel
        }
        return { response: 1, checkboxChecked: false }
      }
    },
    { ownerId, workspaceId: seed.workspaceId, endpoint }
  )
  try {
    await page.getByTestId('next-cloud-pair-start').click()
    await expect(page.getByTestId('next-cloud-pairing')).toHaveAttribute(
      'data-state',
      'waiting',
      wait
    )
  } finally {
    const shown = await app.evaluate(() => Reflect.get(globalThis, '__restorePairingDisplay')())
    expect(shown, 'Expected exactly one owner-bound display for this request').toBe(true)
  }
}

async function pairNewDesktop(
  desktop: Desktop,
  fixture: NextCloudFixture,
  seed: NextCloudHistorySeed
) {
  const { page } = desktop
  const status = await selectVault(page, seed)
  await expect(status).toHaveAttribute('data-state', /^(missingBinding|locked)$/, wait)
  const panel = page.getByTestId('next-cloud-pairing')
  await expect(panel).toHaveAttribute('data-mode', 'unpaired', wait)
  await displayRequest(desktop, seed)
  await page.getByTestId('next-cloud-pair-cancel').click()
  await expect(panel).toHaveAttribute('data-state', 'withdrawn', wait)
  await expect(page.getByTestId('next-cloud-pair-check')).toHaveCount(0)
  await expectCleared(page, seed)
  await displayRequest(desktop, seed, await fixture.pairingSocket())
  await page.getByTestId('next-cloud-pair-check').click()
  const readDiag = () =>
    page.evaluate(() => {
      const boundary = Reflect.get(document, '__cloudBoundary')() as {
        exposed: boolean
        pairing: string[]
        pairingDiag: string[]
      }
      const panelEl = document.querySelector('[data-testid="next-cloud-pairing"]')
      const vaultEl = document.querySelector('[data-testid="next-cloud-encrypted-status"]')
      return {
        exposed: boundary.exposed,
        pairing: boundary.pairing,
        pairingDiag: boundary.pairingDiag,
        uiState: panelEl?.getAttribute('data-state') ?? null,
        uiBusy: panelEl?.getAttribute('data-busy') ?? null,
        uiError: panelEl?.getAttribute('data-error') ?? null,
        vaultState: vaultEl?.getAttribute('data-state') ?? null
      }
    })
  await expect
    .poll(async () => {
      const snap = await readDiag()
      return snap.pairingDiag.length >= 4 || snap.uiError !== null
    }, wait)
    .toBe(true)
  const snap = await readDiag()
  expect(snap.pairing, 'Pairing check did not reach joined: ' + JSON.stringify(snap)).toEqual([
    'pairStart:waiting',
    'pairCancel:withdrawn',
    'pairStart:waiting',
    'pairCheck:joined'
  ])
  await expect(status).toHaveAttribute('data-state', /^(locked|ready)$/, wait)
  await expect(page.getByTestId('next-cloud-encrypted-open')).toBeEnabled(wait)
}

async function openHistory(page: Page, seed: NextCloudHistorySeed, selected = false) {
  if (!selected) {
    const marked = await selectVault(page, seed)
    await expect(marked).toHaveAttribute('data-state', 'locked', wait)
  }
  await expect(page.getByTestId('next-cloud-session')).toHaveCount(0)
  await page.getByTestId('next-cloud-encrypted-open').click()
  const row = page.getByTestId('next-cloud-session').filter({ hasText: seed.title })
  await expect(row).toHaveAttribute('data-session-id', seed.sessionId, wait)
  await expect(row).toHaveAttribute('data-encrypted', 'true')
  await row.click()
  const history = page.getByTestId('next-cloud-history')
  await expect(history).toHaveAttribute('data-session-id', seed.sessionId, wait)
  const rows = history.getByTestId('next-cloud-message')
  await expect(rows).toHaveCount(seed.messages.length, wait)
  for (const [i, expected] of seed.messages.entries()) {
    await expect(rows.nth(i)).toHaveAttribute('data-message-id', expected.id)
    await expect(rows.nth(i)).toHaveAttribute('data-role', expected.role)
    await expect(rows.nth(i)).toContainText(expected.text)
  }
}

async function expectCleared(page: Page, seed: NextCloudHistorySeed) {
  for (const name of ['session', 'history', 'message', 'composer']) {
    await expect(page.getByTestId('next-cloud-' + name)).toHaveCount(0, wait)
  }
  // Do not inject expected plaintext back into an unpaired or revoked window.
  const text = await page.evaluate(() =>
    [
      document.body.textContent ?? '',
      ...Array.from(
        document.querySelectorAll('input,textarea'),
        (field) => (field as HTMLInputElement | HTMLTextAreaElement).value
      )
    ].join('\n')
  )
  const present = [seed.title, ...seed.messages.map((message) => message.text)].some(
    (value) => value.length > 0 && text.includes(value)
  )
  expect(present, 'Inaccessible vault content remains visible').toBe(false)
}

export async function verifyNextCloudEncrypted(options: Options) {
  return encryptedJourney(options, false)
}

export async function verifyNextCloudPairing(options: Options) {
  return encryptedJourney(options, true)
}

/** Standard login is the sole credential entry. On a new desktop exercise
 * the actual pairing UI first, then test durable custody in a cold process. */
async function encryptedJourney(options: Options, fresh: boolean) {
  const fixture = await createNextCloudFixture({
    ...options,
    startDaemon: false,
    encrypted: fresh ? 'pairing' : true
  })
  const { testAccount, workspaceId } = fixture.readyInfo
  const launch = async (next: boolean) =>
    options.launchElectron({
      mainEntry: next ? options.nextCloudMain : options.standardCloudMain,
      profileDir: fixture.profileDir,
      consoleLogPath: devNull,
      env: await fixture.buildEnv(next)
    })
  let current: Desktop | undefined
  const close = async () => {
    const previous = current
    current = undefined
    await options.closeLaunched(previous, fixture.assertProcessGone)
  }
  try {
    const seed = await fixture.seed()
    current = await launch(false)
    const standard = current.page
    await standard.waitForFunction(() => !!Reflect.get(window, 'ipc'))
    const signedIn = await standard.evaluate(async ({ email, password, userId }) => {
      const login = await Reflect.get(window, 'ipc').invoke('auth.signInWithDevEmailPassword', {
        email,
        password,
        rememberMe: true
      })
      return login?.data?.user?.id === userId
    }, testAccount)
    expect(signedIn, 'Standard desktop did not verify the isolated account').toBe(true)
    await standard.evaluate(async (organizationId) => {
      await Reflect.get(window, 'ipc').invoke('auth.setActive', { organizationId })
    }, workspaceId)
    await close()

    current = await launch(true)
    await observeBridge(current.page)
    const hidden = [testAccount.password, seed.title, ...seed.messages.map((m) => m.text)]
    if (fresh) {
      await pairNewDesktop(current, fixture, seed)
      await openHistory(current.page, seed, true)
      await verifyBoundary(current, hidden, [...historyOps, 'pairStart', 'pairCancel', 'pairCheck'])
      await close()
      current = await launch(true)
      await observeBridge(current.page)
    }
    const { page } = current
    await openHistory(page, seed)
    let latest = seed
    if (!fresh) {
      const sent = await verifyNextCloudSend(page, fixture, seed, current.app)
      latest = await verifyNextCloudStop(page, fixture, sent)
      hidden.push(...latest.messages.slice(seed.messages.length).map((m) => m.text))
    }
    const operations = fresh ? historyOps : turnOps
    await verifyBoundary(current, hidden, operations)

    // The approving machine revokes this exact personal device. Leave the
    // desktop untouched until its live authorization observer has cleared it.
    await page.evaluate(() => Reflect.get(document, '__cloudRevokeBegin')())
    await fixture.revoke()
    await expectCleared(page, latest)
    try {
      await expect
        .poll(async () => {
          const link = await page.getByTestId('next-cloud-status').getAttribute('data-link')
          const state = await page
            .getByTestId('next-cloud-encrypted-status')
            .evaluateAll((nodes) => nodes[0]?.getAttribute('data-state'))
          return link === 'revoked' || state === 'accessLost' || state === 'missingBinding'
        }, wait)
        .toBe(true)
    } catch (error) {
      const diag = await page.evaluate(() => Reflect.get(document, '__cloudRevokeDiag')())
      throw new Error(
        'Revoked vault did not enter revoked/accessLost/missingBinding ' +
          JSON.stringify({ fresh, ...diag }),
        { cause: error }
      )
    }
    await verifyBoundary(current, hidden, operations)
    await close()
    await fixture.auditEncrypted()
  } finally {
    try {
      await close()
    } finally {
      await fixture.close()
    }
  }
}
