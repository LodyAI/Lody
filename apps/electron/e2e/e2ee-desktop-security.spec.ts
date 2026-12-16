import { spawn } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import {
  _electron,
  expect,
  test,
  type ElectronApplication,
  type Page
} from '../../../e2e/node_modules/@playwright/test'

const loadLib = () => import('../../cli-rs/parity-e2e/e2ee-e2e-lib.mts')
const electronDir = resolve(__dirname, '..')
const electronBin = createRequire(join(electronDir, 'package.json'))('electron') as string
const log = (...args: unknown[]) => {
  if (process.env.LODY_E2E_VERBOSE) console.log(...args)
}

function startFixture() {
  const env = { ...process.env }
  delete env.NODE_OPTIONS
  const child = spawn(
    process.execPath,
    [
      '--no-use-env-proxy',
      '--import',
      resolve(__dirname, '../scripts/node-test-ts-resolve.mjs'),
      resolve(__dirname, './e2ee-security-fixture.mts')
    ],
    { env, stdio: ['pipe', 'pipe', 'pipe'] }
  )
  let nextId = 1
  let stderr = ''
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>()
  child.stderr.on('data', (chunk) => {
    if (process.env.LODY_E2E_VERBOSE) process.stdout.write(`[fixture!] ${chunk}`)
    stderr = (stderr + chunk.toString('utf8')).slice(-20_000)
  })
  createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', (line) => {
    let msg: { id: number; ok: boolean; result?: unknown; error?: string }
    try {
      msg = JSON.parse(line)
    } catch {
      return log('[fixture]', line)
    }
    const entry = pending.get(msg.id)
    if (!entry) return
    pending.delete(msg.id)
    if (msg.ok) entry.resolve(msg.result)
    else entry.reject(new Error(msg.error ?? 'fixture error'))
  })
  const exited = new Promise<void>((done) =>
    child.once('exit', (code) => {
      for (const entry of pending.values())
        entry.reject(new Error(`fixture exited (${code}):\n${stderr}`))
      pending.clear()
      done()
    })
  )
  const call = <T = any>(op: string, params: Record<string, unknown> = {}): Promise<T> =>
    new Promise((resolveCall, rejectCall) => {
      const id = nextId++
      pending.set(id, { resolve: resolveCall, reject: rejectCall })
      child.stdin.write(`${JSON.stringify({ id, op, params })}\n`)
    })
  return {
    call,
    stderr: () => stderr,
    async close() {
      await call('close').catch(() => {})
      child.stdin.end()
      await exited
    }
  }
}
type Fixture = ReturnType<typeof startFixture>

type Desktop = {
  app: ElectronApplication
  page: Page
  pageErrors: string[]
  reactErrors: string[]
  dataDir: string
  homeDir: string
  close: () => Promise<void>
}

async function launchDesktop(input: {
  root: string
  name: string
  ready: any
  caCertPath: string
  cliToken: string
  rustBin: string
  machineId: string
}): Promise<Desktop> {
  const {
    allocateE2eeHostEndpoint,
    assertProcessGone,
    isolatedEnvironment,
    readDaemonInfo,
    seedCliAccount
  } = await loadLib()
  const base = join(input.root, input.name)
  const dataDir = join(base, 'data')
  const homeDir = join(base, 'home')
  const profile = join(base, 'electron-user-data')
  mkdirSync(homeDir, { recursive: true })
  seedCliAccount(dataDir, {
    userId: input.ready.testAccount.userId,
    email: input.ready.testAccount.email,
    cliToken: input.cliToken,
    machineId: input.machineId
  })
  const app = await _electron.launch({
    cwd: electronDir,
    executablePath: electronBin,
    env: isolatedEnvironment(homeDir, dataDir, {
      ...(await allocateE2eeHostEndpoint()),
      LODY_E2E_SELFHOST_URL: input.ready.convexUrl,
      LODY_E2E_SELFHOST_SITE_URL: input.ready.siteUrl,
      LODY_E2E_SELFHOST_WORKER_URL: input.ready.workerUrl,
      LODY_E2E_CA_CERT: input.caCertPath,
      LODY_CA_BUNDLE: input.caCertPath,
      LODY_CLI_RUNTIME: 'rust-strict',
      LODY_RUST_CLI_BIN: input.rustBin,
      LODY_E2EE_DEV_CUSTODY: '1',
      LODY_LORO_STREAMS_WS_ENABLED: 'true',
      LODY_ELECTRON_USER_DATA_DIR: profile,
      LODY_ELECTRON_PLAINTEXT_AUTH_STORAGE: '1',
      LODY_ELECTRON_DISABLE_SHELL_ENV: '1',
      LODY_ELECTRON_DISABLE_SYSTEM_PROXY_ENV: '1'
    }),
    args: [
      join(electronDir, 'out/main/index.js'),
      `--user-data-dir=${profile}`,
      '--lang=en-US',
      '--disable-background-networking',
      '--no-proxy-server',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1',
      ...(process.platform === 'linux' ? ['--no-sandbox'] : [])
    ],
    timeout: 60_000
  })
  if (process.env.LODY_E2E_VERBOSE) {
    app.process().stdout?.on('data', (c) => process.stdout.write(`[${input.name}:main] ${c}`))
    app.process().stderr?.on('data', (c) => process.stdout.write(`[${input.name}:main!] ${c}`))
  }
  const pageErrors: string[] = []
  const reactErrors: string[] = []
  const page = await app.firstWindow()
  page.on('pageerror', (err) => pageErrors.push(err.message))
  page.on('console', (msg) => {
    if (process.env.LODY_E2E_VERBOSE) console.log(`[${input.name}] ${msg.text()}`)
    if (msg.type() === 'error' && msg.text().includes('Minified React error'))
      reactErrors.push(msg.text())
  })
  const electronPid = app.process().pid!
  let closing: Promise<void> | undefined
  const close = () =>
    (closing ??= (async () => {
      const daemon = await readDaemonInfo(dataDir).catch(() => undefined)
      await app.close().catch(() => {})
      for (const pid of [electronPid, ...(daemon ? [daemon.pid] : [])]) {
        await expect
          .poll(
            () => {
              try {
                assertProcessGone(pid)
                return 'exited'
              } catch {
                return 'alive'
              }
            },
            { timeout: 20_000 }
          )
          .toBe('exited')
      }
    })())
  return { app, page, pageErrors, reactErrors, dataDir, homeDir, close }
}

/** Invoke a real preload IPC channel; main validates the sender, input and account. */
function ipc<T = any>(page: Page, channel: string, ...args: unknown[]): Promise<T> {
  return page.evaluate(
    ([c, a]) => (window as any).ipc.invoke(c, ...(a as unknown[])) as Promise<T>,
    [channel, args] as const
  )
}

async function assertRendererHealthy(desktop: Desktop) {
  expect(desktop.pageErrors).toEqual([])
  expect(desktop.reactErrors).toEqual([])
  const body = await desktop.page.evaluate(() => document.body?.innerText ?? '')
  expect(body).not.toMatch(/Minified React error|RangeError|Cannot read properties of undefined/i)
}

async function assertZeroLeaks(fixture: Fixture) {
  const audit = await fixture.call('audit')
  log('audit', JSON.stringify(audit))
  expect(audit.violations).toEqual([])
  expect(audit.plaintextAttachmentHits).toEqual([])
  expect(audit.riverrunHits).toEqual([])
  expect(audit.riverrunSqliteHits).toEqual([])
}

test.setTimeout(900_000)

test('E5+E6a remote Rust daemon pairing, cross-machine dispatch, revocation and epoch rotation', async () => {
  const rustBin = process.env.LODY_RUST_CLI_BIN
  const acpBin = process.env.LODY_SCRIPTED_ACP_BIN
  if (!rustBin || !acpBin) throw new Error('Set LODY_RUST_CLI_BIN and LODY_SCRIPTED_ACP_BIN')
  const fixture = startFixture()
  let desktop: Desktop | undefined
  const childPids: number[] = []
  try {
    const started = await fixture.call('start', {
      rustBin: resolve(rustBin),
      acpBin: resolve(acpBin)
    })
    const ready = started.ready
    log('ready', JSON.stringify(ready))
    const accountId: string = ready.testAccount.userId
    const ownerMachineId = `desk-${randomUUID()}`
    desktop = await launchDesktop({
      root: started.root,
      name: 'owner',
      ready,
      caCertPath: started.caCertPath,
      cliToken: started.cliToken,
      rustBin: resolve(rustBin),
      machineId: ownerMachineId
    })
    const { page } = desktop
    await page.waitForFunction(() => 'ipc' in window)

    // Owner signs in through main's real Better Auth client.
    await ipc(page, 'auth.signInWithDevEmailPassword', {
      email: ready.testAccount.email,
      password: ready.testAccount.password,
      rememberMe: true
    })
    // Main caches the verified session identity that owns E2EE custody.
    await expect
      .poll(async () => JSON.stringify(await ipc(page, 'auth.getSession')), { timeout: 30_000 })
      .toContain(accountId)

    // Electron main prepares the signed genesis; the cloud commits exactly that original.
    const requestId = randomUUID()
    const slug = `sec-${requestId.slice(0, 8)}`
    const prepared = await ipc(page, 'e2ee.prepareCreation', {
      accountId,
      requestId,
      name: 'Security E2E',
      slug
    })
    const created = await fixture.call('convex', {
      kind: 'action',
      path: 'e2eeWorkspaces:create',
      args: {
        accountId,
        name: 'Security E2E',
        slug,
        requestId,
        genesisRecordHex: prepared.genesisRecordHex,
        deviceCredentialHash: prepared.deviceCredentialHash,
        developerMode: true
      }
    })
    expect(created).toMatchObject({ contentMode: 'e2ee', genesisHash: prepared.genesisHashHex })
    const workspaceId: string = created.workspaceId
    await ipc(page, 'e2ee.recordCreated', {
      workspaceId,
      genesisHash: created.genesisHash,
      requestId
    })
    const opened = await ipc(page, 'e2ee.open', workspaceId)
    log('opened', JSON.stringify(opened))

    // Daemon 1: the Rust daemon Electron supervises, admitted as this desktop's local agent.
    await expect
      .poll(async () => (await ipc(page, 'cli.getState')).phase, { timeout: 60_000 })
      .toBe('running')
    const local = await ipc(page, 'e2ee.prepareLocalAgent', workspaceId)
    log('prepareLocalAgent', JSON.stringify(local))
    const admitted = await ipc(page, 'e2ee.admitLocalAgent', workspaceId, local.pairingSessionId)
    log('admitLocalAgent', JSON.stringify(admitted))
    await fixture.call('attachDaemon', {
      name: 'd1',
      dataDir: desktop.dataDir,
      homeDir: desktop.homeDir
    })
    const doctorWs = async (name: string) =>
      ((await fixture.call('doctor', { name }))?.e2ee?.workspaces ?? []).find(
        (w: any) => w.workspaceId === workspaceId
      )
    await expect
      .poll(async () => (await doctorWs('d1'))?.state, { timeout: 60_000 })
      .toBe('unlocked')

    // ---------------------------------------------------------------- E5
    // A second, independent machine (own data dir, HOME and machineId) running the
    // headless `lody machine pair` flow, then `lody start`.
    const remoteMachineId = `remote-${randomUUID()}`
    await fixture.call('prepareMachine', {
      name: 'd2',
      machineId: remoteMachineId,
      userId: accountId,
      email: ready.testAccount.email
    })
    const machineDevices = async () =>
      (await ipc(page, 'e2ee.managementState', workspaceId)).devices.filter(
        (d: any) => d.kind === 'machine'
      )
    expect((await machineDevices()).map((d: any) => d.machineId)).toEqual([ownerMachineId])

    const offer = await ipc(page, 'e2ee.beginRemoteMachinePairing', workspaceId)
    const token = /^lody machine pair --offer ([A-Za-z0-9_-]+)$/.exec(offer.command)?.[1]
    expect(token).toBeTruthy()
    const pairing = await fixture.call('pairStart', { name: 'd2', offer: token })
    childPids.push(pairing.pid)
    log('pairStart', JSON.stringify(pairing))
    // R12: the eight-group fingerprint is printed before any admission exists.
    const summary: string = pairing.waiting.confirmationSummary
    expect(summary).toMatch(/^[0-9a-f]{8}( [0-9a-f]{8}){7}$/)
    expect(pairing.waiting).toMatchObject({ workspaceId, machineId: remoteMachineId })
    expect(pairing.exitCode).toBeNull()

    const inspected = await ipc(
      page,
      'e2ee.inspectRemoteMachinePairing',
      workspaceId,
      offer.pairingSessionId
    )
    log('inspect', JSON.stringify(inspected))
    expect(inspected.summary).toBe(summary)
    expect(inspected.macVerified).toBe(true)
    // Claimed but not approved: the verified ledger still admits no remote device.
    expect((await machineDevices()).map((d: any) => d.machineId)).toEqual([ownerMachineId])
    // A fingerprint that differs from the one the machine printed is refused.
    const wrong = summary.replace(/^[0-9a-f]/, (c) => (c === '0' ? '1' : '0'))
    await expect(
      ipc(page, 'e2ee.approveRemoteMachinePairing', workspaceId, offer.pairingSessionId, wrong)
    ).rejects.toThrow()
    expect((await machineDevices()).map((d: any) => d.machineId)).toEqual([ownerMachineId])

    const approved = await ipc(
      page,
      'e2ee.approveRemoteMachinePairing',
      workspaceId,
      offer.pairingSessionId,
      summary
    )
    log('approved', JSON.stringify(approved))
    expect(approved.admitted).toBe(true)
    const receipt = await fixture.call('pairFinish')
    log('pairFinish', JSON.stringify(receipt))
    expect(receipt.code).toBe(0)
    const paired = JSON.parse(receipt.stdout)
    expect(paired).toMatchObject({ ok: true, workspaceId, machineId: remoteMachineId })
    expect(paired.confirmationSummary).toBe(summary)
    expect((await machineDevices()).map((d: any) => d.machineId).sort()).toEqual(
      [ownerMachineId, remoteMachineId].sort()
    )

    childPids.push((await fixture.call('startDaemon', { name: 'd2' })).pid)
    await expect
      .poll(async () => (await doctorWs('d2'))?.state, { timeout: 60_000 })
      .toBe('unlocked')

    log('d1 doctor', JSON.stringify(await doctorWs('d1')))
    log('d2 doctor', JSON.stringify(await doctorWs('d2')))

    // Cross-machine encrypted session, attachment and chat: Daemon 1 -> Daemon 2.
    const canary = (kind: string) => `CANARY_${kind}_${randomBytes(16).toString('hex')}`
    const fileCanary = canary('XFILE')
    const replyCanary = canary('XREPLY')
    const receiptCanary = canary('XRCPT')
    const rotatedCanary = canary('ROTATED')
    for (const [label, text] of Object.entries({
      fileCanary,
      replyCanary,
      receiptCanary,
      rotatedCanary
    }))
      await fixture.call('canary', { label, text })
    const projA = await fixture.call('setupProject', {
      name: 'd1',
      machineId: ownerMachineId,
      workspaceId
    })
    const projB = await fixture.call('setupProject', {
      name: 'd2',
      machineId: remoteMachineId,
      workspaceId
    })
    await expect
      .poll(
        async () =>
          (await fixture.call('seesMachine', {
            name: 'd1',
            workspaceId,
            machineId: remoteMachineId
          })) &&
          (await fixture.call('seesMachine', {
            name: 'd2',
            workspaceId,
            machineId: ownerMachineId
          })),
        { timeout: 30_000 }
      )
      .toBe(true)
    await fixture.call('openController', {
      name: 'd1',
      workspaceId,
      machineId: ownerMachineId,
      userId: accountId,
      cfgId: projA.cfgId,
      localProjectId: projA.localProjectId,
      repoDir: projA.repoDir
    })
    expect(
      (await fixture.call('turn', { name: 'd1', prompt: 'controller ready' })).text
    ).toBeTruthy()

    const fileBytes = Buffer.from(`cross-machine-file ${fileCanary}\n`, 'utf8')
    const filePath = join(projA.repoDir, 'cross-machine.txt')
    await fixture.call('writeFile', { path: filePath, base64: fileBytes.toString('base64') })
    const createOp = `op-create-${randomBytes(4).toString('hex')}`
    const create = await fixture.call('mcp', {
      name: 'd1',
      tool: 'lody_session_create',
      args: {
        operationId: createOp,
        machineId: remoteMachineId,
        agentConfigId: projB.cfgId,
        workContext: { kind: 'local', projectId: projB.localProjectId },
        prompt: '[SCRIPTED:INSPECT_ATTACHMENTS]',
        attachments: [filePath],
        wait: true,
        timeoutSeconds: 30
      },
      timeoutMs: 60_000
    })
    log('create', create.raw.slice(0, 600))
    expect(create.raw.startsWith('accepted:')).toBe(true)
    const createItem = create.parsed?.completion?.value?.items?.[0]
    expect(createItem?.status).toBe('succeeded')
    const remoteSid: string = createItem.target.sessionId
    const inspectText = String(createItem.output?.text ?? '')
    const inspectJson = JSON.parse(
      inspectText.slice(inspectText.indexOf('ATTACHMENTS_JSON:') + 'ATTACHMENTS_JSON:'.length)
    )
    expect(inspectJson.fileDigests?.[0]).toMatchObject({
      exists: true,
      byteLen: fileBytes.length,
      sha256: createHash('sha256').update(fileBytes).digest('hex')
    })

    const chatOp = `op-chat-${randomBytes(4).toString('hex')}`
    const chat = await fixture.call('mcp', {
      name: 'd1',
      tool: 'lody_session_chat',
      args: { operationId: chatOp, sessionId: remoteSid, prompt: `[SCRIPTED:REPLY:${replyCanary}]` }
    })
    expect(chat.raw.startsWith('accepted:')).toBe(true)
    await expect
      .poll(
        async () =>
          JSON.stringify(
            (
              await fixture.call('mcp', {
                name: 'd1',
                tool: 'lody_session_history',
                args: { sessionId: remoteSid, limit: 5 }
              })
            ).parsed
          ).includes(replyCanary),
        { timeout: 40_000 }
      )
      .toBe(true)

    // The completed remote operation is delivered back to the controller's inbox.
    const rcptOp = `op-rcpt-${randomBytes(4).toString('hex')}`
    const rcpt = await fixture.call('mcp', {
      name: 'd1',
      tool: 'lody_session_chat',
      args: {
        operationId: rcptOp,
        sessionId: remoteSid,
        prompt: `[SCRIPTED:REPLY:${receiptCanary}]`
      }
    })
    expect(rcpt.raw.startsWith('accepted:')).toBe(true)
    await expect
      .poll(
        async () =>
          (await fixture.call('controllerHistory', { name: 'd1' })).some(
            (e: any) =>
              e.role === 'user' &&
              JSON.stringify(e).includes(rcptOp) &&
              JSON.stringify(e).includes(receiptCanary)
          ),
        { timeout: 40_000 }
      )
      .toBe(true)
    await assertZeroLeaks(fixture)

    // ---------------------------------------------------------------- E6 (part 1)
    const beforeRevoke = await ipc(page, 'e2ee.managementState', workspaceId)
    log('management', JSON.stringify(beforeRevoke))
    const remoteDevice = beforeRevoke.devices.find((d: any) => d.machineId === remoteMachineId)
    expect(remoteDevice).toMatchObject({ kind: 'machine', self: false })
    const epochBefore: number = beforeRevoke.epoch
    await ipc(page, 'e2ee.revokeDeviceAndRotate', workspaceId, remoteDevice.key)
    const afterRevoke = await ipc(page, 'e2ee.managementState', workspaceId)
    log('after revoke', JSON.stringify(afterRevoke))
    expect(afterRevoke.epoch).toBe(epochBefore + 1)
    expect(afterRevoke.devices.some((d: any) => d.machineId === remoteMachineId)).toBe(false)
    await expect
      .poll(async () => (await doctorWs('d2'))?.state ?? 'absent', { timeout: 60_000 })
      .not.toBe('unlocked')
    log('d2 doctor after revoke', JSON.stringify(await doctorWs('d2')))

    // Daemon 1 receives the rotated key from the publishing desktop before it writes.
    await expect
      .poll(async () => (await doctorWs('d1'))?.installedEpochs ?? [], { timeout: 60_000 })
      .toContain(epochBefore + 1)
    // The revoked machine holds no E+1 key and fails closed for reads and writes.
    const d2Revoked = await doctorWs('d2')
    expect(d2Revoked).toMatchObject({
      state: 'removed',
      allowsReads: false,
      allowsWrites: false,
      isFailClosed: true
    })
    expect(d2Revoked.installedEpochs ?? []).not.toContain(epochBefore + 1)
    // A fresh canary written by Daemon 1 under epoch E+1.
    const rotated = await fixture.call('turn', {
      name: 'd1',
      prompt: `[SCRIPTED:REPLY:${rotatedCanary}]`
    })
    expect(rotated.text).toContain(rotatedCanary)
    expect((await doctorWs('d1'))?.writeGraceDeadlineMs ?? null).toBeNull()
    // The revoked machine can no longer be dispatched to.
    const late = await fixture
      .call('mcp', {
        name: 'd1',
        tool: 'lody_session_chat',
        args: {
          sessionId: remoteSid,
          prompt: `[SCRIPTED:REPLY:${rotatedCanary}]`,
          wait: true,
          timeoutSeconds: 15
        },
        timeoutMs: 60_000
      })
      .catch((error: Error) => ({ raw: `error:${error.message}` }))
    log('late dispatch', JSON.stringify(late).slice(0, 400))
    expect(JSON.stringify(late)).toContain('unknown or revoked signer device')
    // Nothing written after revocation (nor the wiped earlier reply) reaches the revoked disk.
    expect(
      await fixture.call('scanMachine', { name: 'd2', labels: ['replyCanary', 'rotatedCanary'] })
    ).toEqual([])

    await assertRendererHealthy(desktop)
    await assertZeroLeaks(fixture)
  } finally {
    await desktop?.close()
    await fixture.close()
    const { assertProcessGone } = await loadLib()
    for (const pid of childPids) assertProcessGone(pid)
  }
})
