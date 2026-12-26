import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { channel } from 'node:diagnostics_channel'
import { readFile, stat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import { basename, dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import tls from 'node:tls'
import {
  _electron,
  expect,
  test as base,
  type Page
} from '../../../e2e/node_modules/@playwright/test'
import type { MobileSelfhostReadyInfo } from '../../cli-rs/parity-e2e/mobile-selfhost-server.mts'
import type { E2eeSandbox } from '../../cli-rs/parity-e2e/e2ee-e2e-lib.mts'

const electronDir = resolve(__dirname, '..')
const executablePath = createRequire(join(electronDir, 'package.json'))('electron') as string
const debug = resolve(electronDir, '../cli-rs/target/debug')
const rustBin = process.env.LODY_RUST_CLI_BIN || join(debug, 'lody')
const acpBin = process.env.LODY_SCRIPTED_ACP_BIN || join(debug, 'lody-scripted-acp')
const load = async () => {
  await import('../scripts/node-test-ts-resolve.mjs')
  return import('./e2ee-ios-interop-helper.mts')
}
type Helper = Awaited<ReturnType<typeof load>>
type Call = Awaited<ReturnType<Helper['mobileEngine']>>['call']
type Invoke = (method: string, ...args: unknown[]) => Promise<any>
const wait = { timeout: 30000 }
const test = base.extend<{ box: E2eeSandbox }>({
  box: async ({}, use) => {
    const h = await load()
    const box = h.createIsolatedE2eeSandbox()
    const roots = tls.getCACertificates('default')
    try {
      await use(box)
    } finally {
      try {
        await box.close()
      } catch (e) {
        if (e instanceof AggregateError) console.error(e.errors)
        throw e
      } finally {
        tls.setDefaultCACertificates(roots)
      }
    }
  }
})
let mobileBin: string
test.beforeAll(async () => {
  if (process.env.LODY_E2E_INTEROP_DRIVER_BIN) {
    mobileBin = process.env.LODY_E2E_INTEROP_DRIVER_BIN
    return
  }
  test.setTimeout(510000)
  const h = await load()
  const build = h.createIsolatedE2eeSandbox()
  try {
    mobileBin = h.compileMobile(build.root)
  } finally {
    await build.close()
  }
})
test.setTimeout(150000)

async function launch(
  h: Helper,
  box: E2eeSandbox,
  info: MobileSelfhostReadyInfo,
  env: Record<string, string>
) {
  const profile = join(box.root, 'profile')
  const app = await _electron.launch({
    cwd: electronDir,
    executablePath,
    env: {
      ...env,
      LODY_CLI_RUNTIME: 'rust-strict',
      LODY_RUST_CLI_BIN: rustBin,
      LODY_E2E_SELFHOST_URL: info.convexUrl,
      LODY_E2E_SELFHOST_SITE_URL: info.siteUrl,
      LODY_E2E_SELFHOST_WORKER_URL: info.workerUrl,
      LODY_E2E_CA_CERT: info.caCertPath!,
      NODE_EXTRA_CA_CERTS: info.caCertPath!,
      LODY_ELECTRON_USER_DATA_DIR: profile,
      LODY_ELECTRON_PLAINTEXT_AUTH_STORAGE: '1',
      LODY_ELECTRON_DISABLE_SHELL_ENV: '1',
      LODY_ELECTRON_DISABLE_SYSTEM_PROXY_ENV: '1'
    },
    args: [
      join(electronDir, 'out/main/index.js'),
      '--user-data-dir=' + profile,
      '--lang=en-US',
      '--disable-background-networking',
      '--use-mock-keychain',
      '--no-proxy-server',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE *.localhost, EXCLUDE localhost, EXCLUDE 127.0.0.1'
    ]
  })
  const pageErrors: string[] = [],
    reactErrors: string[] = []
  function watch(page: Page) {
    page.on('pageerror', (e) => pageErrors.push(e.message))
    page.on('console', (m) => {
      if (
        m.type() === 'error' &&
        /react error|react-dom|uncaught|maximum update depth|invalid hook call/i.test(m.text())
      )
        reactErrors.push(m.text())
    })
  }
  app.on('window', watch)
  app.windows().forEach(watch)
  const pids = new Set([app.process().pid!])
  box.own(async () => {
    const run = await h.readDaemonInfo(box.dataDir).catch(() => null)
    if (run) pids.add(run.pid)
    const { closeDesktopApp } = await import('./e2ee-selfhost-fixture.mts')
    await closeDesktopApp(app)
    for (const pid of pids) await expect(async () => h.assertProcessGone(pid)).toPass(wait)
    console.log({
      pageErrors: pageErrors.length,
      reactErrors: reactErrors.length,
      processesGone: pids.size
    })
    expect({ pageErrors, reactErrors }).toEqual({ pageErrors: [], reactErrors: [] })
  })
  const page = await app.firstWindow()
  const ipc: Invoke = (method, ...args) =>
    page.evaluate(({ method, args }) => Reflect.get(window, 'ipc').invoke(method, ...args), {
      method,
      args
    })
  await expect(page.locator('#root')).toContainText(/\S/, wait)
  const { email, password, userId } = info.testAccount
  expect(
    (await ipc('auth.signInWithDevEmailPassword', { email, password, rememberMe: true })).error
  ).toBeFalsy()
  await ipc('auth.getSession')
  expect(await ipc('e2ee.account')).toMatchObject({ userId })
  await expect
    .poll(() => ipc('cli.getState'), wait)
    .toMatchObject({
      phase: 'running',
      runtimeOwnership: 'owned',
      runtime: { supervisor: { pid: app.process().pid } }
    })
  const run = await h.readDaemonInfo(box.dataDir)
  pids.add(run.pid)
  expect(pids.size).toBe(2)
  return ipc
}

async function convex(
  ipc: Invoke,
  info: MobileSelfhostReadyInfo,
  kind: 'action' | 'query',
  path: string,
  args: object
) {
  const jwt = await ipc('auth.convexToken')
  const response = await fetch(info.convexUrl + '/api/' + kind, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + jwt.data.token, 'content-type': 'application/json' },
    body: JSON.stringify({ path, args: [args], format: 'convex_encoded_json' })
  })
  expect(response.status, path).toBe(200)
  const result = await response.json()
  expect(result.status, path).toBe('success')
  return result.value
}

async function listHints(ipc: Invoke, info: MobileSelfhostReadyInfo, workspaceId: string) {
  const workspaces = await convex(ipc, info, 'query', 'e2eeMembers:workspaces', {})
  const hint = workspaces.find((w: { id: string }) => w.id === workspaceId)
  expect(hint).toBeDefined()
  return [
    { workspaceId, name: hint.name, genesisHash: hint.genesisHash, membershipId: hint.membershipId }
  ]
}

async function createDesktop(ipc: Invoke, info: MobileSelfhostReadyInfo) {
  const { genesisHashHex, ...prepared } = await ipc('e2ee.prepareCreation', {
    requestId: randomUUID(),
    accountId: info.testAccount.userId,
    name: 'Interop desktop',
    slug: 'interop-desktop'
  })
  const result = await convex(ipc, info, 'action', 'e2eeWorkspaces:create', {
    ...prepared,
    developerMode: true
  })
  expect(result).toMatchObject({ genesisHash: genesisHashHex, contentMode: 'e2ee' })
  const { workspaceId, genesisHash } = result
  await ipc('e2ee.recordCreated', { workspaceId, genesisHash, requestId: prepared.requestId })
  expect(await ipc('e2ee.open', workspaceId)).toMatchObject({
    memberRole: 'owner',
    hasCurrentKey: true,
    genesisHash
  })
  const local = await ipc('e2ee.prepareLocalAgent', workspaceId)
  expect(await ipc('e2ee.admitLocalAgent', workspaceId, local.pairingSessionId)).toMatchObject({
    admitted: true
  })
  return workspaceId as string
}
async function pairMachine(
  h: Helper,
  box: E2eeSandbox,
  env: Record<string, string>,
  call: Call,
  info: MobileSelfhostReadyInfo,
  workspaceId: string,
  machineId: string
) {
  const { offer, offerId } = await call('e2eeMachineOffer', {
    workspaceId,
    operation: 'create',
    deploymentUrl: info.convexUrl,
    ingressUrl: info.workerUrl
  })
  const proc = h.superviseChild(
    spawn(rustBin, ['machine', 'pair', '--e2ee-offer', '-', '--json'], { env, stdio: 'pipe' })
  )
  box.own(proc.stop)
  const lines = createInterface({ input: proc.child.stderr! })
  const stderrLines: string[] = []
  let stdout = ''
  proc.child.stdout!.on('data', (chunk) => (stdout += chunk))
  proc.child.stdin!.end(offer + '\n')
  let confirmationSummary: string | undefined
  for await (const line of lines) {
    stderrLines.push(line)
    if (!line.startsWith('{')) continue
    let value: any
    try {
      value = JSON.parse(line)
    } catch {
      continue
    }
    if (value.status === 'waitingForApproval') {
      expect(value).toMatchObject({ workspaceId, machineId })
      confirmationSummary = value.confirmationSummary
      break
    }
  }
  if (!confirmationSummary) {
    const { code, signal } = await proc.exited
    throw new Error(
      `lody machine pair exited before waitingForApproval (code=${code}, signal=${signal}):\nstderr:\n${stderrLines.join('\n')}\nstdout:\n${stdout}`
    )
  }
  let stderrTail = ''
  proc.child.stderr!.on('data', (chunk) => (stderrTail += chunk))
  expect(confirmationSummary).toMatch(/^[a-f0-9]{8}( [a-f0-9]{8}){7}$/)
  const params = { workspaceId, offerId }
  await expect
    .poll(() => call('e2eeMachineOffer', { ...params, operation: 'poll' }), wait)
    .toMatchObject({ status: 'claimed', machineId, confirmationSummary })
  expect(
    await call('e2eeMachineOffer', {
      ...params,
      operation: 'approve',
      machineId,
      confirmationSummary
    })
  ).toMatchObject({ status: 'approved', machineId })
  const exit = await proc.exited
  const stderr = [...stderrLines, stderrTail].filter(Boolean).join('\n')
  expect(
    exit.code,
    `lody machine pair exited with code=${exit.code} signal=${exit.signal}\nstderr:\n${stderr}\nstdout:\n${stdout}`
  ).toBe(0)
  expect(JSON.parse(stdout)).toMatchObject({
    ok: true,
    workspaceId,
    machineId,
    confirmationSummary
  })
  h.assertProcessGone(proc.pid!)
  return proc.pid!
}

function observe(info: MobileSelfhostReadyInfo) {
  const stats = {
    convex: 0,
    site: 0,
    worker: 0,
    encryptedReads: 0,
    encryptedWrites: 0,
    site410: 0,
    site403: 0
  }
  const requests = channel('http.server.request.start')
  const watch = (event: unknown) => {
    const { request: req, response: res } = event as {
      request: IncomingMessage
      response: ServerResponse
    }
    const origin = 'https://127.0.0.1:' + req.socket.localPort
    const path = req.url || ''
    if (origin === info.siteUrl) {
      stats.site++
      res.once('finish', () => {
        if (res.statusCode === 410) stats.site410++
        if (res.statusCode === 403) stats.site403++
      })
    }
    if (origin === info.convexUrl && path.startsWith('/api/')) stats.convex++
    if (origin === info.workerUrl) {
      stats.worker++
      if (path.startsWith('/ds/lody-ec/')) {
        if (req.method === 'GET') stats.encryptedReads++
        if (req.method === 'POST') stats.encryptedWrites++
      }
    }
  }
  requests.subscribe(watch)
  return { stats, close: () => requests.unsubscribe(watch) }
}

function scriptedChildren(daemonPid: number) {
  const rows = execFileSync('/bin/ps', ['-axo', 'pid=,ppid=,comm='], { encoding: 'utf8' })
    .trim()
    .split('\n')
  const pids: number[] = []
  for (const row of rows) {
    const match = row.match(/^\s*(\d+)\s+(\d+)\s+(.+)$/)
    if (match && Number(match[2]) === daemonPid && basename(match[3]) === basename(acpBin))
      pids.push(Number(match[1]))
  }
  return pids
}

async function startServer(h: Helper, box: E2eeSandbox, x: 'X1' | 'X2') {
  const certDir = join(box.root, 'tls')
  const cert = h.ensureDevTlsCerts(certDir)
  expect(cert.method).toBe('mkcert')
  tls.setDefaultCACertificates([
    ...tls.getCACertificates('default'),
    await readFile(cert.caCertPath, 'utf8')
  ])
  const server = await h.startMobileSelfhostServer({
    publicUrl: '',
    port: 0,
    splitOrigins: true,
    certDir,
    startDaemon: false,
    seedE2ee: false
  })
  box.own(server.close)
  const info = server.readyInfo
  const { convexUrl, siteUrl, workerUrl } = info
  expect(new Set([convexUrl, siteUrl, workerUrl]).size).toBe(3)
  for (const url of [convexUrl, siteUrl, workerUrl]) expect(new URL(url).protocol).toBe('https:')
  expect(info.caCertPath).toBe(cert.caCertPath)
  const observed = observe(info)
  const canaries: Record<string, string> = {}
  function register(label: string) {
    const text = label + '-' + randomUUID()
    canaries[label] = text
    return text
  }
  const desk = register(x + '-DESK-CHAT'),
    mobile = register(x + '-IOS-CHAT')
  const note = x === 'X1' ? register('X1-DESK-TODAY') : undefined
  const pids = new Set<number>()
  box.own(async () => {
    observed.close()
  })
  const audit = async (path: string) => {
    const response = await fetch(convexUrl + '/__audit/' + path)
    expect(response.status).toBe(200)
    return response.json()
  }
  for (const [label, text] of Object.entries(canaries)) {
    expect(
      (
        await fetch(convexUrl + '/__audit/canaries', {
          method: 'POST',
          body: JSON.stringify({ label, text })
        })
      ).status
    ).toBe(201)
  }
  box.own(async () => {
    const dir = dirname(server.dataDir)
    for (const file of ['riverrun.sqlite', 'riverrun.sqlite-wal'])
      expect((await stat(join(dir, file))).size).toBeGreaterThan(0)
    const violations = await audit('violations'),
      attachments = await audit('plaintext-attachment-hits'),
      hits = await h.scanDirectoryForCanaries(dir, canaries)
    console.log(
      x,
      JSON.stringify({
        ...observed.stats,
        canaries: Object.keys(canaries).length,
        violations: violations.length,
        plaintextAttachmentHits: attachments.length,
        riverrun: hits.length
      })
    )
    expect({ violations, attachments, hits }).toEqual({ violations: [], attachments: [], hits: [] })
    expect(observed.stats).toMatchObject({ site410: 0, site403: 0 })
    for (const n of [
      observed.stats.site,
      observed.stats.convex,
      observed.stats.encryptedReads,
      observed.stats.encryptedWrites
    ])
      expect.soft(n).toBeGreaterThan(0)
  })
  box.own(async () => {
    for (const pid of pids) await expect(async () => h.assertProcessGone(pid)).toPass(wait)
    console.log(x, 'additional processes gone', pids.size)
  })
  return { info, cliToken: server.cliToken, desk, mobile, note, pids }
}

type Room = Awaited<ReturnType<Helper['desktopRoom']>>
async function desktopRead(h: Helper, session: Room, prompt: string) {
  await expect
    .poll(async () => {
      await session.sync()
      const history = session.doc.toJSON().history ?? []
      const user = history.find((e: any) => e.role === 'user' && e.inputConfig?.prompt === prompt)
      if (!user) return 'missing user'
      return h.assistantText(
        history.find((e: any) => e.role === 'assistant' && e.userTurnId === user.id && e.finished)
      )
    }, wait)
    .toContain('Echo: ' + prompt)
  expect(session.decrypted()).toBeGreaterThan(0)
}

for (const x of ['X1', 'X2'] as const) {
  test(
    x + ' ' + (x === 'X1' ? 'desktop' : 'mobile') + ' creates, pairs and exchanges encrypted turns',
    async ({ box }) => {
      const h = await load()
      const { info, cliToken, desk, mobile, note, pids } = await startServer(h, box, x)
      const {
        convexUrl,
        siteUrl,
        workerUrl,
        testAccount: { userId, email }
      } = info
      const machineId = randomUUID(),
        sessionId = randomUUID()
      h.seedCliAccount(box.dataDir, { userId, email, cliToken, machineId })
      const env = box.env({
        ...(await h.allocateE2eeHostEndpoint()),
        LODY_AUTH_URL: convexUrl,
        LODY_AUTH_SITE_URL: siteUrl,
        LODY_SERVER_URL: workerUrl,
        LODY_LORO_STREAMS_BASE_URL: workerUrl,
        LODY_CA_BUNDLE: info.caCertPath!,
        LODY_E2EE_DEV_CUSTODY: '1'
      })
      const mobileBox = h.createIsolatedE2eeSandbox()
      box.own(mobileBox.close)
      const { call, projects, pid } = await h.mobileEngine(mobileBin, mobileBox, info)
      pids.add(pid)
      console.log(x, 'mobile ready', convexUrl, siteUrl, workerUrl)
      const daemonEnv =
        x === 'X2'
          ? { ...env, LODY_SERVER_URL: convexUrl, NODE_EXTRA_CA_CERTS: info.caCertPath! }
          : env
      async function create() {
        if (x === 'X1') {
          const ipc = await launch(h, box, info, env)
          const workspaceId = await createDesktop(ipc, info)
          return { workspaceId, ipc }
        }
        const { workspaceId, genesisHash } = await call('e2eeCreateWorkspace', {
          name: 'Interop mobile'
        })
        pids.add(await pairMachine(h, box, daemonEnv, call, info, workspaceId, machineId))
        const daemon = h.spawnOwned(rustBin, ['start'], {
          env: daemonEnv,
          stdio: ['ignore', 'ignore', 'pipe']
        })
        box.own(daemon.stop)
        daemon.child.stderr!.resume()
        pids.add(daemon.pid!)
        await expect
          .poll(async () => (await h.readDaemonInfo(box.dataDir).catch(() => null))?.pid, wait)
          .toBe(daemon.pid)
        return { workspaceId: workspaceId as string, genesisHash: genesisHash as string }
      }
      const creator = await create()
      const { workspaceId } = creator
      await expect
        .poll(
          async () =>
            JSON.parse(
              await h.runCommand(
                rustBin,
                ['doctor', '--daemon', '--json'],
                daemonEnv,
                h.repoRoot,
                AbortSignal.timeout(5000)
              )
            ).e2ee?.workspaces,
          wait
        )
        .toContainEqual(
          expect.objectContaining({ workspaceId, state: 'unlocked', allowsWrites: true })
        )
      const run = await h.readDaemonInfo(box.dataDir)
      const project = await h.machineProject(box, run, workspaceId, machineId, acpBin)
      const projectId = machineId + ':local:' + project.localProjectId
      const date = '2026-12-16'
      const open = async (ipc: Invoke) => {
        const session = await h.desktopRoom(ipc, workspaceId, 'session-' + sessionId, workerUrl)
        box.own(session.close)
        return session
      }
      const recordAcp = () => {
        const acp = scriptedChildren(run.pid)
        expect(acp.length, 'daemon must own the scripted ACP').toBeGreaterThan(0)
        for (const pid of acp) pids.add(pid)
      }
      const ctx = { workspaceId, sessionId }
      const mobileRead = async (prompt: string) => {
        await expect(async () => {
          const { markdown } = await call('conversationMarkdown', {
            ...ctx,
            incompleteNotice: 'incomplete'
          })
          expect(markdown).toContain('## User\n\n' + prompt)
          expect(markdown).toContain('## Assistant\n\nEcho: ' + prompt)
        }).toPass(wait)
      }
      const attach = async () => {
        expect(await call('e2eeStatus', { workspaceId })).toMatchObject({ state: 'unlocked' })
        await call('hello', { protocol: 1, generation: 1, workspaceId })
        await expect
          .poll(async () => {
            await call('requestCatalog', { workspaceId })
            return [...projects]
          }, wait)
          .toContain(projectId)
      }
      if (creator.ipc) {
        const ipc = creator.ipc
        const session = await open(ipc)
        await h.sendDesktop(
          ipc,
          workspaceId,
          workerUrl,
          session,
          sessionId,
          userId,
          machineId,
          desk,
          project
        )
        await desktopRead(h, session, desk)
        recordAcp()
        await h.today(ipc, workspaceId, userId, date, note!, workerUrl)
        console.log(x, 'desktop chat and Today synced')
        const hints = await listHints(ipc, info, workspaceId)
        const { pairingCode: pairingString, pairingSessionId } = await call('e2eePairStart', {
          workspaceId,
          mode: 'requester'
        })
        const preview = await ipc('e2ee.inspectAccountPairing', pairingString, hints)
        expect(preview.workspaces).toContainEqual(expect.objectContaining({ workspaceId }))
        expect(
          (
            await ipc(
              'e2ee.approveAccountPairing',
              { requestId: preview.requestId, pairingString, workspaceIds: [workspaceId] },
              hints
            )
          ).workspaces
        ).toContainEqual({ workspaceId, outcome: 'admitted' })
        const poll = await call('e2eePairPoll', { workspaceId, pairingSessionId })
        expect(poll, poll.errorCode).toMatchObject({
          status: 'completed',
          pairingSessionId,
          completedWorkspaceId: workspaceId
        })
        await attach()
        await call('openSession', ctx)
        await mobileRead(desk)
        await expect
          .poll(() => call('today', { workspaceId, date }), wait)
          .toEqual({ live: true, rows: [note] })
        await call('sendTurn', {
          ...ctx,
          machineId,
          userId,
          text: mobile,
          id: randomUUID(),
          agentType: 'scripted-acp',
          cliType: 'custom'
        })
        await desktopRead(h, session, mobile)
      } else {
        await attach()
        expect(
          await call('createSession', {
            ...ctx,
            machineId,
            agentConfigId: project.cfgId,
            projectId,
            userId,
            preferRoost: false,
            prompt: mobile,
            title: 'Mobile interop'
          })
        ).toMatchObject({ state: 'created' })
        await call('openSession', ctx)
        await mobileRead(mobile)
        recordAcp()
        const other = h.createIsolatedE2eeSandbox()
        box.own(other.close)
        h.seedCliAccount(other.dataDir, { userId, email, cliToken, machineId: randomUUID() })
        const ipc = await launch(
          h,
          other,
          info,
          other.env({
            ...(await h.allocateE2eeHostEndpoint()),
            LODY_CA_BUNDLE: info.caCertPath!,
            LODY_E2EE_DEV_CUSTODY: '1'
          })
        )
        const hints = await listHints(ipc, info, workspaceId)
        const request = await ipc('e2ee.requestAccountPairing', { workspaceId }, hints)
        expect(
          await call('e2eePairApprove', {
            workspaceId,
            pairingCode: request.pairingString,
            approve: true
          })
        ).toMatchObject({ status: 'approved' })
        await expect
          .poll(() => ipc('e2ee.accountPairingRequest', hints), wait)
          .toMatchObject({ status: 'joined' })
        expect(await ipc('e2ee.open', workspaceId)).toMatchObject({
          hasCurrentKey: true,
          genesisHash: creator.genesisHash
        })
        const session = await open(ipc)
        await desktopRead(h, session, mobile)
        await h.sendDesktop(
          ipc,
          workspaceId,
          workerUrl,
          session,
          sessionId,
          userId,
          machineId,
          desk
        )
        await mobileRead(desk)
      }
      recordAcp()
      console.log(x, 'both turns decrypted')
    }
  )
}
