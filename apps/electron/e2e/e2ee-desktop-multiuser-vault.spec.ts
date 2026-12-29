import { randomUUID } from 'node:crypto'
import { channel } from 'node:diagnostics_channel'
import { mkdir, readdir, stat } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import {
  _electron,
  expect,
  test,
  type Page,
  type ElectronApplication
} from '../../../e2e/node_modules/@playwright/test'
import type { MobileSelfhostServer } from '../../cli-rs/parity-e2e/mobile-selfhost-server.mts'

const electronDir = resolve(__dirname, '..')
const electron = createRequire(join(electronDir, 'package.json'))('electron') as string
const rustBin = process.env.LODY_RUST_CLI_BIN!
const harness = async () => {
  await import('../scripts/node-test-ts-resolve.mjs')
  return import('./e2ee-multiuser-vault-helper.mts')
}

test.setTimeout(120_000)

async function launch(
  server: MobileSelfhostServer,
  site: string,
  cleanups: Array<() => Promise<void>>,
  credentials = { ...server.readyInfo.testAccount, cliToken: server.cliToken },
  preview = false
) {
  const h = await harness()
  const sandbox = h.createIsolatedE2eeSandbox()
  cleanups.push(sandbox.close)
  const profile = join(sandbox.root, 'user-data')
  await mkdir(profile)
  expect(await readdir(profile)).toEqual([])
  expect(await readdir(sandbox.dataDir)).toEqual([])
  const machineId = randomUUID()
  h.seedCliAccount(sandbox.dataDir, { ...credentials, machineId })
  const env = sandbox.env({
    ...(await h.allocateE2eeHostEndpoint()),
    LODY_E2E_SELFHOST_URL: server.httpsOrigin,
    LODY_E2E_SELFHOST_SITE_URL: site,
    LODY_CLI_RUNTIME: 'rust-strict',
    LODY_RUST_CLI_BIN: preview ? await h.previewBinary(sandbox.root, rustBin) : rustBin,
    LODY_E2EE_DEV_CUSTODY: '1',
    LODY_ELECTRON_USER_DATA_DIR: profile,
    LODY_ELECTRON_PLAINTEXT_AUTH_STORAGE: '1',
    LODY_ELECTRON_DISABLE_SHELL_ENV: '1',
    LODY_ELECTRON_DISABLE_SYSTEM_PROXY_ENV: '1'
  })
  const app = await _electron.launch({
    cwd: electronDir,
    executablePath: electron,
    env,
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
  const pids = new Set([app.process().pid!])
  const pageErrors: string[] = []
  const reactErrors: string[] = []
  const watch = (page: Page) => {
    page.on('pageerror', (e) => pageErrors.push(e.message))
    page.on('console', (m) => {
      if (
        m.type() === 'error' &&
        /react error|react-dom|uncaught|maximum update depth/i.test(m.text())
      )
        reactErrors.push(m.text())
    })
  }
  app.on('window', watch)
  app.windows().forEach(watch)
  let closed = false
  const close = async () => {
    if (closed) return
    const run = await h.readDaemonInfo(sandbox.dataDir).catch(() => null)
    if (run) pids.add(run.pid)
    const { closeDesktopApp } = await import('./e2ee-selfhost-fixture.mts')
    await closeDesktopApp(app)
    closed = true
    for (const pid of pids)
      await expect(async () => h.assertProcessGone(pid)).toPass({ timeout: 10000 })
    expect(pageErrors).toEqual([])
    expect(reactErrors).toEqual([])
    console.log(
      'closed',
      pids.size,
      'processes; pageErrors=' + pageErrors.length,
      'reactErrors=' + reactErrors.length
    )
  }
  cleanups.push(close)
  const page = await app.firstWindow()
  const ipc = (method: string, ...args: unknown[]) =>
    page.evaluate(async ({ method, args }) => Reflect.get(window, 'ipc').invoke(method, ...args), {
      method,
      args
    })
  await expect(page.locator('#root')).toContainText(/\S/, { timeout: 15000 })
  const { email, password, userId } = credentials
  const auth = await ipc('auth.signInWithDevEmailPassword', { email, password, rememberMe: true })
  expect(auth.error).toBeFalsy()
  await ipc('auth.getSession')
  expect(await ipc('e2ee.account')).toMatchObject({ userId })
  await expect
    .poll(() => ipc('cli.getState'), { timeout: 15000 })
    .toMatchObject({
      phase: 'running',
      runtimeOwnership: 'owned',
      runtime: { supervisor: { pid: app.process().pid } }
    })
  const run = await h.readDaemonInfo(sandbox.dataDir)
  expect(run.pid).toBeGreaterThan(0)
  pids.add(run.pid)
  expect(pids.size).toBe(2)
  return { app, ipc, close, sandbox, env, machineId, userId }
}

type Profile = Awaited<ReturnType<typeof launch>>
async function createWorkspace(owner: Profile, server: MobileSelfhostServer) {
  const { ipc } = owner
  const { genesisHashHex, ...prepared } = await ipc('e2ee.prepareCreation', {
    requestId: randomUUID(),
    accountId: owner.userId,
    name: 'Desktop encrypted',
    slug: 'desktop-encrypted'
  })
  const jwt = await ipc('auth.convexToken')
  const response = await fetch(server.httpsOrigin + '/api/action', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + jwt.data.token, 'content-type': 'application/json' },
    body: JSON.stringify({
      path: 'e2eeWorkspaces:create',
      args: [{ ...prepared, developerMode: true }],
      format: 'convex_encoded_json'
    })
  })
  const result = await response.json()
  expect(result).toMatchObject({ value: { genesisHash: genesisHashHex, contentMode: 'e2ee' } })
  const { workspaceId, genesisHash } = result.value
  await ipc('e2ee.recordCreated', { workspaceId, genesisHash, requestId: prepared.requestId })
  expect(await ipc('e2ee.open', workspaceId)).toMatchObject({
    memberRole: 'owner',
    hasCurrentKey: true,
    genesisHash
  })
  const pairing = await ipc('e2ee.prepareLocalAgent', workspaceId)
  expect(await ipc('e2ee.admitLocalAgent', workspaceId, pairing.pairingSessionId)).toMatchObject({
    admitted: true
  })
  const h = await harness()
  await expect
    .poll(
      async () =>
        JSON.parse(
          await h.runCommand(
            rustBin,
            ['doctor', '--daemon', '--json'],
            owner.env,
            h.repoRoot,
            AbortSignal.timeout(5000)
          )
        ).e2ee?.workspaces,
      { timeout: 30000 }
    )
    .toContainEqual(expect.objectContaining({ workspaceId, state: 'unlocked', allowsWrites: true }))
  return workspaceId as string
}

async function journey(
  canaries: Record<string, string>,
  body: (
    owner: Profile,
    id: string,
    server: MobileSelfhostServer,
    fresh: (
      account?: typeof server.readyInfo.testAccount & { cliToken: string }
    ) => Promise<Profile>
  ) => Promise<void>,
  preview = false
) {
  const h = await harness()
  expect(rustBin).toBeTruthy()
  const server = await h.startMobileSelfhostServer({
    port: 0,
    publicUrl: '',
    httpOnly: true,
    startDaemon: false,
    seedE2ee: false
  })
  const cleanups = [server.close]
  const plaintextAttachmentHits: string[] = []
  const encryptedMethods = new Set<string>()
  const requests = channel('http.server.request.start')
  const observe = (event: unknown) => {
    const { request } = event as { request: IncomingMessage }
    const path = request.url?.split('?')[0] ?? ''
    if (path.startsWith('/ds/lody-ec/') && request.method) encryptedMethods.add(request.method)
    if (/\/session-(files|images)(\/|$)|^\/api\/attachments/.test(path))
      plaintextAttachmentHits.push(path)
  }
  requests.subscribe(observe)
  const failures: unknown[] = []
  try {
    for (const [label, text] of Object.entries(canaries)) {
      const registration = await fetch(server.httpsOrigin + '/__audit/canaries', {
        method: 'POST',
        body: JSON.stringify({ label, text })
      })
      expect(registration.status).toBe(201)
    }
    cleanups.push(async () => {
      const audit = await fetch(server.httpsOrigin + '/__audit/violations')
      expect(audit.ok).toBe(true)
      const violations = await audit.json()
      const riverrunDir = dirname(server.dataDir)
      for (const file of ['riverrun.sqlite', 'riverrun.sqlite-wal'])
        expect((await stat(join(riverrunDir, file))).size).toBeGreaterThan(0)
      expect([...encryptedMethods]).toEqual(expect.arrayContaining(['GET', 'POST']))
      const hits = await h.scanDirectoryForCanaries(riverrunDir, canaries)
      console.log(
        'violations=' + violations.length,
        'plaintextAttachmentHits=' + plaintextAttachmentHits.length,
        'riverrunHits=' + hits.length
      )
      expect({ violations, plaintextAttachmentHits, hits }).toEqual({
        violations: [],
        plaintextAttachmentHits: [],
        hits: []
      })
    })
    const site = await h.desktopAuthSite(server.httpsOrigin)
    cleanups.push(site.close)
    const owner = await launch(server, site.url, cleanups, undefined, preview)
    const id = await createWorkspace(owner, server)
    await body(owner, id, server, (account) => launch(server, site.url, cleanups, account))
  } catch (e) {
    failures.push(e)
  } finally {
    for (const cleanup of cleanups.reverse())
      try {
        await cleanup()
      } catch (e) {
        failures.push(e)
      }
    requests.unsubscribe(observe)
  }
  if (failures.length > 1) throw new AggregateError(failures, failures.map(String).join('\n'))
  if (failures.length) throw failures[0]
}

async function selectFile(app: ElectronApplication, path: string) {
  await app.evaluate(({ dialog }, file) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: file })
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] })
  }, path)
}

test('E6-Vault cold recovery from file and password', async () => {
  const canary = randomUUID()
  await journey({ canary }, async (owner, id, server, fresh) => {
    const h = await harness()
    const sid = randomUUID()
    await h.session(owner.ipc, id, sid, canary)
    const file = join(owner.sandbox.root, 'backup.lodyrecovery')
    await selectFile(owner.app, file)
    const password = randomUUID()
    expect(await owner.ipc('e2ee.createRecoveryVault', { method: 'file' })).toMatchObject({
      outcome: 'created'
    })
    expect((await stat(file)).size).toBeGreaterThan(0)
    expect(await owner.ipc('e2ee.setRecoveryPassword', { password })).toEqual({
      outcome: 'updated'
    })
    expect(await owner.ipc('e2ee.setupWorkspaceRecovery', id, 'file')).toMatchObject({
      recoverable: true
    })
    await owner.close()
    for (const method of ['file', 'password']) {
      const cold = await fresh()
      if (method === 'file') await selectFile(cold.app, file)
      const restored = await cold.ipc(
        'e2ee.restoreFromRecoveryFile',
        method,
        method === 'password' ? { password } : undefined
      )
      expect(restored).toMatchObject({
        outcome: 'restored',
        results: [{ workspaceId: id, outcome: 'Committed' }]
      })
      expect(await cold.ipc('e2ee.open', id)).toMatchObject({ hasCurrentKey: true })
      const read = await h.session(cold.ipc, id, sid)
      expect(read.history[0].inputConfig.prompt).toBe(canary)
      expect(read.frames.length).toBeGreaterThan(0)
      await cold.close()
    }
  })
})

test('E6-MultiUser approved member reads history and loses access on removal and rotation', async () => {
  const before = randomUUID(),
    after = randomUUID()
  await journey({ before, after }, async (owner, id, server, fresh) => {
    const h = await harness()
    const sid = randomUUID()
    await h.session(owner.ipc, id, sid, before)
    const email = 'member@lody.test',
      password = randomUUID()
    const invitation = await owner.ipc('auth.inviteMember', {
      organizationId: id,
      email,
      role: 'member'
    })
    expect(invitation.data).toMatchObject({ email, status: 'pending' })
    const offer = await owner.ipc('e2ee.createMemberInvitation', {
      workspaceId: id,
      mode: 'email',
      email
    })
    const signup = await fetch(server.httpsOrigin + '/api/auth/sign-up/email', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password, name: 'Desktop member' })
    })
    expect(signup.ok).toBe(true)
    const { user, token: memberSession } = await signup.json()
    expect(user.id).not.toBe(owner.userId)
    const code = await fetch(server.httpsOrigin + '/api/auth/device/code', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_id: 'lody-cli' })
    })
    expect(code.ok).toBe(true)
    const approval = await fetch(server.httpsOrigin + '/api/cli/device/approve', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + memberSession, 'content-type': 'application/json' },
      body: JSON.stringify({ userCode: (await code.json()).user_code })
    })
    expect(approval.ok).toBe(true)
    const { apiKey: cliToken } = await approval.json()
    expect(cliToken).toBeTruthy()
    expect(cliToken).not.toBe(server.cliToken)
    const member = await fresh({ userId: user.id, email, password, cliToken })
    const accepted = await member.ipc('auth.acceptInvitation', { invitationId: invitation.data.id })
    expect(accepted.error).toBeFalsy()
    const token = await member.ipc('auth.convexToken')
    const preview = await fetch(server.httpsOrigin + '/api/query', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token.data.token, 'content-type': 'application/json' },
      body: JSON.stringify({
        path: 'e2eeMembers:preview',
        args: [{ token: offer.token }],
        format: 'convex_encoded_json'
      })
    })
    const { value } = await preview.json()
    expect(value).toMatchObject({ status: 'available', matchesRecipient: true })
    const request = await member.ipc('e2ee.prepareMemberJoin', {
      ...value.offer,
      genesisRecordHex: value.genesisRecordHex
    })
    expect(request).toMatchObject({
      state: 'pending',
      accountId: user.id,
      workspaceId: id,
      requestId: expect.stringMatching(/^[0-9a-f]{32}$/)
    })
    const { requestId } = request
    expect(await member.ipc('e2ee.claimMemberJoin', id, requestId)).toMatchObject({
      ready: false,
      state: 'pending'
    })
    const pending = await owner.ipc('e2ee.memberJoinRequests', id)
    expect(pending.items).toContainEqual(expect.objectContaining({ requestId, accountId: user.id }))
    const reviewed = pending.items.find((item) => item.requestId === requestId)!.keyPackageHex
    await owner.ipc('e2ee.approveMemberJoin', id, requestId, 'explicit', reviewed)
    await expect
      .poll(() => member.ipc('e2ee.claimMemberJoin', id, requestId), { timeout: 20000 })
      .toMatchObject({ ready: true })
    const status = await member.ipc('e2ee.open', id)
    expect(status).toMatchObject({
      membershipId: requestId,
      memberRole: 'member',
      hasCurrentKey: true
    })
    const history = await h.session(member.ipc, id, sid)
    expect(history.history[0].inputConfig.prompt).toBe(before)
    expect(h.frameEpoch(history.frames[0])).toBe(status.epoch)
    await owner.ipc('e2ee.removeMember', id, requestId)
    expect(await owner.ipc('e2ee.status', id)).toMatchObject({
      rotationRequired: true,
      epoch: status.epoch
    })
    await owner.ipc('e2ee.updateKeys', id)
    const rotated = await owner.ipc('e2ee.status', id)
    expect(rotated).toMatchObject({
      rotationRequired: false,
      epoch: status.epoch + 1,
      hasCurrentKey: true
    })
    const next = randomUUID()
    await h.session(owner.ipc, id, next, after)
    const read = await h.session(owner.ipc, id, next)
    expect(read.history[0].inputConfig.prompt).toBe(after)
    expect(h.frameEpoch(read.frames[0])).toBe(rotated.epoch)
    await expect(member.ipc('e2ee.openContent', id, read.frames[0])).rejects.toThrow(
      /e2ee_key-pending/
    )
    const lost = await member.ipc('e2ee.refresh', id, { keyMode: 'none' })
    expect(lost).toMatchObject({
      epoch: rotated.epoch,
      membershipId: null,
      memberRole: null,
      hasCurrentKey: false
    })
    await expect(member.ipc('e2ee.openContent', id, read.frames[0])).rejects.toThrow(
      /e2ee_invalid-ledger/
    )
  })
})

test('E4 encrypted schedule dispatches signed intent and rejects a changed signature', async () => {
  const replies = { valid: randomUUID(), tampered: randomUUID() }
  await journey(replies, async (owner, id, server) => {
    const h = await harness()
    const { dataDir } = owner.sandbox
    const project = await h.scheduleProject(
      owner.ipc,
      dataDir,
      id,
      owner.machineId,
      server.projectDir,
      owner.userId
    )
    const [bad, good] = await h.publishSchedules(
      owner.ipc,
      id,
      owner.userId,
      owner.machineId,
      project,
      replies
    )
    await expect
      .poll(() => h.runs(dataDir, id), { timeout: 35000 })
      .toContainEqual({
        scheduleId: bad.scheduleId,
        state: 'retry_wait',
        error: 'E2EE_SCHEDULE_NOT_AUTHORIZED'
      })
    await expect(async () => {
      const remote = await h.session(owner.ipc, id, good.sid)
      expect(remote.frames.length).toBeGreaterThan(0)
      expect(remote.history).toContainEqual(
        expect.objectContaining({
          role: 'user',
          scheduleRun: expect.objectContaining({
            scheduleId: good.scheduleId,
            definitionFingerprint: good.fingerprint
          })
        })
      )
      expect(remote.history).toContainEqual(
        expect.objectContaining({
          role: 'assistant',
          finished: true,
          items: expect.arrayContaining([
            expect.objectContaining({ type: 'text', text: replies.valid })
          ])
        })
      )
    }).toPass({ timeout: 45000 })
    expect(await h.localHistory(dataDir, id, bad.sid)).toEqual([])
  })
})

test('Web Preview verifies remote encrypted session/preview-status and renders the local endpoint', async () => {
  const html = randomUUID(),
    message = randomUUID(),
    sid = randomUUID()
  await journey(
    { html, message, rpcSession: `"sessionId":"${sid}"`, rpcMethod: 'session/preview-status' },
    async (owner, id, server) => {
      const h = await harness()
      const { machineId, userId, ipc } = owner
      await h.session(ipc, id, sid, message)
      await h.previewSession(owner.sandbox.dataDir, id, machineId, userId, sid)
      const site = await h.previewTarget(html)
      const local = (method: string, params: object) =>
        ipc('machineRpc.send', {
          workspaceId: id,
          machineId,
          method,
          params: { sessionId: sid, ...params }
        })
      try {
        await h.reportPreview(
          owner.sandbox.dataDir,
          id,
          machineId,
          sid,
          server.projectDir,
          site.target
        )
        await expect(async () => {
          const remote = await h.session(ipc, id, sid)
          expect(remote.history[0].inputConfig.prompt).toBe(message)
          expect(remote.preview?.candidate).toMatchObject({
            status: 'available',
            target: site.target
          })
          expect(remote.frames.length).toBeGreaterThan(0)
        }).toPass({ timeout: 15000 })
        expect(await h.remotePreviewStatus(ipc, id, machineId, sid, userId)).toMatchObject({
          ok: true,
          result: { type: 'session/preview-status_response', sessionId: sid, success: true }
        })
        const acquired = await local('session/preview-endpoint-acquire', {
          requestedByUserId: userId,
          target: site.target
        })
        expect(acquired).toMatchObject({ ok: true, result: { success: true } })
        const { endpointId, viewerUrl } = acquired.result.endpoint
        try {
          expect(new URL(viewerUrl).hostname).toMatch(/^lody-[a-z0-9-]+\.localhost$/)
          const content = await owner.app.evaluate(async ({ BrowserWindow }, url) => {
            const viewer = new BrowserWindow({
              show: false,
              webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true }
            })
            try {
              await viewer.loadURL(url)
              return await viewer.webContents.executeJavaScript(
                'document.querySelector("main")?.innerText'
              )
            } finally {
              viewer.destroy()
            }
          }, viewerUrl)
          expect(content).toBe(html)
        } finally {
          expect(await local('session/preview-endpoint-release', { endpointId })).toMatchObject({
            ok: true,
            result: { success: true }
          })
        }
      } finally {
        await site.close()
      }
    },
    true
  )
})
