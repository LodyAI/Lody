import { execFileSync } from 'node:child_process'
import { randomBytes, randomUUID, createHash } from 'node:crypto'
import {
  mkdir,
  mkdtemp,
  writeFile,
  readFile,
  stat,
  readdir,
  copyFile,
  rename
} from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { request } from 'node:https'
import { DatabaseSync } from 'node:sqlite'
import { _electron, test, expect, type Page } from '../../../e2e/node_modules/@playwright/test'
import type { AppServerBridgeStatus } from '../src/main/services/app-server-runtime'

const fixture = () => import('./e2ee-selfhost-fixture.mts')
const harness = () => import('../../cli-rs/parity-e2e/e2ee-e2e-lib.mts')
const binary =
  process.env.LODY_APP_SERVER_BIN ?? resolve(__dirname, '../../cli-rs/target/debug/lody-app-server')
test.setTimeout(120000)
test.beforeAll(async () => {
  if (process.env.LODY_E2E_DESKTOP_PREBUILT === '1') return
  test.setTimeout(600000)
  ;(await fixture()).buildDesktop()
})

async function execute<T = unknown>(page: Page, command: Record<string, unknown>): Promise<T> {
  return page.evaluate(
    (command) =>
      new Promise<T>((resolve, reject) => {
        const nonce = crypto.randomUUID()
        let port: MessagePort | undefined
        const close = () => {
          clearTimeout(deadline)
          window.removeEventListener('message', receive)
          port?.close()
        }
        const deadline = setTimeout(() => {
          close()
          reject(new Error('Step 3 RPC deadline exceeded for ' + command.action))
        }, 30000)
        function receive(event: MessageEvent) {
          if (event.source !== window || event.data !== nonce || !event.ports.length) return
          window.removeEventListener('message', receive)
          port = event.ports[0]
          port.onmessage = ({ data }) => {
            if (data.type === 'ready')
              port!.postMessage({
                type: 'rpc-request',
                id: nonce,
                method: 'client/execute',
                params: { command }
              })
            if (data.type !== 'rpc-response' || data.id !== nonce) return
            close()
            if (data.error) reject(new Error(command.action + ': ' + data.error.message))
            else resolve(data.result.reply.data)
          }
        }
        window.addEventListener('message', receive)
        Reflect.get(window, 'ipc').acquireBridgePort(nonce)
      }),
    command
  )
}

async function selfhostJson(url: string, ca: Buffer, body?: unknown) {
  return new Promise<unknown>((resolve, reject) => {
    const req = request(
      url,
      { ca, method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json' } },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('error', reject)
        res.on('end', () => {
          try {
            expect(res.statusCode).toBe(body ? 201 : 200)
            resolve(JSON.parse(Buffer.concat(chunks).toString()))
          } catch (error) {
            reject(error)
          }
        })
      }
    )
    req.on('error', reject)
    req.end(JSON.stringify(body))
  })
}

async function checkLocks(dataDir: string) {
  const locks = (await readdir(dataDir, { recursive: true })).filter((file) =>
    file.endsWith('.lock')
  )
  for (const name of ['app-server.lock', 'storage.lock', 'loro/files.lock'])
    expect(locks.some((file) => file.endsWith(name))).toBe(true)
  for (const file of locks) {
    const path = join(dataDir, file)
    if (process.platform === 'darwin')
      execFileSync('perl', [
        '-MFcntl=:flock',
        '-e',
        'open(my $f, "+<", $ARGV[0]) or die $!; flock($f, LOCK_EX | LOCK_NB) or die $!',
        path
      ])
    else execFileSync('flock', ['-n', path, 'true'])
  }
}

test('Step 3 creates, syncs and reopens an encrypted Today page through the renderer bridge', async () => {
  const { closeDesktopApp } = await fixture()
  const { startMobileSelfhostServer } =
    await import('../../cli-rs/parity-e2e/mobile-selfhost-server.mts')
  const {
    assertProcessGone,
    allocateE2eeHostEndpoint,
    createIsolatedE2eeSandbox,
    scanDirectoryForCanaries,
    readDaemonInfo
  } = await harness()
  const box = createIsolatedE2eeSandbox()
  const { dataDir, root } = box
  const pageErrors: string[] = []
  const reactErrors: string[] = []
  const profileDir = join(root, 'profile')
  const date = '2026-12-17'
  const today = 'encrypted-today-' + randomUUID()
  const loro = join(dataDir, 'loro')
  const noCredentials = async () =>
    expect(
      (await readdir(dataDir, { recursive: true })).filter((file) =>
        file.endsWith('credentials.json')
      )
    ).toEqual([])
  try {
    const server = await startMobileSelfhostServer({
      port: 0,
      splitOrigins: true,
      startDaemon: false,
      seedE2ee: false,
      certDir: join(root, 'certs')
    })
    box.own(server.close)
    const {
      convexUrl: serverOrigin,
      siteUrl,
      workerUrl,
      caCertPath,
      testAccount
    } = server.readyInfo
    const { userId, email, password } = testAccount
    expect(serverOrigin).toMatch(/^https:/)
    const ca = await readFile(caCertPath!)
    const serverId = selfhostServerId(serverOrigin)
    const discovery = await selfhostJson(serverOrigin + '/.well-known/lody-configuration', ca)
    await writeFile(
      join(dataDir, 'server-profile.json'),
      JSON.stringify({
        serverId,
        serverOrigin,
        discovery,
        network: { no_proxy: [], custom_ca_bundle_path: caCertPath }
      }),
      { mode: 0o600, flag: 'wx' }
    )
    await selfhostJson(serverOrigin + '/__audit/canaries', ca, { label: 'today', text: today })
    const probe = join(root, 'observe.cjs')
    await writeFile(
      probe,
      `
      const { channel } = require('node:diagnostics_channel')
      const record = value => require('node:fs').appendFileSync(process.env.CHILD_LOG, JSON.stringify(value) + '\\n')
      channel('net.client.socket').subscribe(({ socket }) => {
        socket.once('connect', () => {
          if (socket.remoteAddress) return
          const expected = new Set(['host/auth-token', 'host/kek-wrap', 'host/kek-unwrap', '"shuttingDown":true'])
          let tail = ''
          socket.on('data', chunk => {
            const text = tail + chunk.toString('latin1')
            for (const key of expected) {
              if (text.includes(key)) {
                record({ observed: key })
                expected.delete(key)
              }
            }
            tail = text.slice(-24)
          })
        })
      })
      channel('child_process').subscribe(({ process: child }) => {
        child.once('spawn', () => {
          if (child.spawnfile === process.env.LODY_RUST_CLI_BIN && child.spawnargs.includes('start'))
            record({ daemon: child.pid })
          if (child.spawnfile === process.env.LODY_APP_SERVER_BIN && child.spawnargs.includes('serve'))
            child.once('exit', (code, signal) => record({ server: child.pid, code, signal }))
        })
      })
    `
    )
    let workspaceId = ''
    let previousPid: number | undefined
    for (const cold of [false, true]) {
      await noCredentials()
      const log = join(root, cold ? 'cold.jsonl' : 'first.jsonl')
      const electronDir = resolve(__dirname, '..')
      const app = await _electron.launch({
        executablePath: require('electron'),
        cwd: electronDir,
        env: {
          ...box.env(),
          NO_PROXY: 'localhost,127.0.0.1,::1',
          ...(await allocateE2eeHostEndpoint()),
          CHILD_LOG: log,
          LODY_DESKTOP_APP_SERVER: '1',
          LODY_DESKTOP_APP_SERVER_MODULES: 'step3',
          LODY_APP_SERVER_BIN: binary,
          LODY_E2E_SELFHOST_URL: serverOrigin,
          LODY_E2E_SELFHOST_SITE_URL: siteUrl,
          LODY_E2E_SELFHOST_WORKER_URL: workerUrl,
          LODY_E2E_CA_CERT: caCertPath!,
          SSL_CERT_FILE: caCertPath!,
          LODY_CLI_RUNTIME: 'rust-strict',
          LODY_RUST_CLI_BIN: process.env.LODY_RUST_CLI_BIN ?? join(dirname(binary), 'lody'),
          LODY_NATIVE_WORKSPACE_META: '1',
          LODY_NATIVE_E2EE: '1',
          LODY_E2EE_DEV_CUSTODY: '1',
          LODY_ELECTRON_PLAINTEXT_AUTH_STORAGE: '1',
          LODY_ELECTRON_USER_DATA_DIR: profileDir,
          LODY_ELECTRON_DISABLE_SHELL_ENV: '1',
          LODY_ELECTRON_DISABLE_SYSTEM_PROXY_ENV: '1'
        },
        args: [
          '-r',
          probe,
          join(electronDir, 'out/main/index.js'),
          '--user-data-dir=' + profileDir,
          '--lang=en-US',
          '--disable-background-networking',
          '--no-proxy-server',
          '--use-mock-keychain',
          '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1'
        ]
      })
      const electronPid = app.process().pid!
      let pid: number | undefined
      try {
        app.context().on('weberror', (error) => pageErrors.push(error.error().message))
        app.context().on('console', (msg) => {
          if (
            msg.type() === 'error' &&
            /react error|react-dom|react\.dev\/errors|error occurred in the </i.test(msg.text())
          )
            reactErrors.push(msg.text())
        })
        const page = await app.firstWindow()
        await page
          .locator('#root > :not([data-lody-boot-shell])')
          .first()
          .waitFor({ state: 'attached' })
        const invoke = (channel: string, ...args: unknown[]) =>
          page.evaluate(
            ({ channel, args }) => Reflect.get(window, 'ipc').invoke(channel, ...args),
            { channel, args }
          )
        const status = () => invoke('app.getAppServerBridgeStatus')
        await expect.poll(status, { timeout: 25000 }).toMatchObject({
          cutoverEnabled: true,
          active: true,
          bridgeReady: true,
          hostControlActive: true,
          ownership: 'spawned',
          serverInstanceId: expect.stringMatching(/\S/),
          modules: {
            workspaceMeta: true,
            roostSessions: true,
            todayBridge: true,
            e2eeRuntime: true
          }
        })
        const run = join(dataDir, 'run')
        const metadata = JSON.parse(await readFile(join(run, 'app-server.json'), 'utf8'))
        pid = metadata.pid
        expect(pid).toBeGreaterThan(0)
        expect(pid).not.toBe(previousPid)
        previousPid = pid
        const socket = join(run, 'app-server.sock')
        expect(metadata.endpoint).toBe('unix://' + socket)
        expect((await stat(socket)).isSocket()).toBe(true)
        expect(
          execFileSync('lsof', ['-nP', '-a', '-p', String(pid), '-U', '-Fn'], { encoding: 'utf8' })
        ).toContain(socket)
        if (!cold) expect(await invoke('cli.restart')).toMatchObject({ ok: true })
        await expect.poll(status).toMatchObject({ daemonPid: pid })
        if (!cold || (await invoke('auth.getLoginState')).phase !== 'authenticated') {
          expect(
            await invoke('auth.signInWithDevEmailPassword', { email, password, rememberMe: true })
          ).toMatchObject({ data: { user: { id: userId } } })
        }
        await expect
          .poll(() => invoke('auth.getLoginState'))
          .toMatchObject({ phase: 'authenticated', session: { user: { id: userId } } })
        await noCredentials()
        expect(
          await execute(page, { domain: 'auth', action: 'current_token_status' })
        ).toMatchObject({ serverId, authenticated: true })
        const e2ee = (action: string) =>
          execute(page, { domain: 'e2ee', action, workspace_id: workspaceId, payload: {} })
        if (cold) await e2ee('unlock')
        else {
          const created = await execute<{ workspaceId: string }>(page, {
            domain: 'extended',
            namespace: 'runtime',
            action: 'e2eeCreateWorkspace',
            schema_version: 1,
            payload: { name: 'Step 3 Vault' }
          })
          workspaceId = created.workspaceId
          expect(workspaceId).toMatch(/\S/)
          await e2ee('sync_ledger')
        }
        const state = (await e2ee('status')) as {
          phase: string
          canSealWrites: boolean
          installedEpochs: number[]
        }
        console.log({
          cold,
          pid,
          phase: state.phase,
          canSealWrites: state.canSealWrites,
          installedEpochs: state.installedEpochs
        })
        expect(state).toMatchObject({
          workspaceId,
          phase: 'unlocked',
          canSealWrites: true,
          installedEpochs: expect.arrayContaining([0]),
          securityMode: { mode: 'encrypted' }
        })
        const custody = join(dataDir, 'desktop-host-e2e-v1')
        const sealed = (await readdir(custody)).filter((name) => name.endsWith('.sealed'))
        expect(sealed.length).toBeGreaterThan(0)
        for (const name of sealed) expect((await stat(join(custody, name))).size).toBe(60)
        const workspace = (action: string) =>
          execute(page, { domain: 'workspace', action, workspace_id: workspaceId })
        expect(await workspace('attach')).toMatchObject({ securityMode: { mode: 'encrypted' } })
        const note = (action: string, command?: unknown) =>
          execute(page, {
            domain: 'extended',
            namespace: 'today',
            action,
            schema_version: 1,
            payload: { workspaceId, userId, date, command }
          })
        const opened = await note('open_page')
        if (cold) {
          expect(opened).toMatchObject({ visible: [{ text: today }] })
        } else {
          expect(await note('command', { type: 'insertFirst', text: today })).toMatchObject({
            changed: true
          })
          expect(await workspace('sync')).toMatchObject({ blockedRooms: 0 })
          const stream =
            server.riverrunOrigin +
            '/ds/lody-ec/' +
            encodeURIComponent([workspaceId, 'td', userId, date].join(':'))
          let bytes = 0
          await expect
            .poll(
              async () => {
                const res = await fetch(stream + '?offset=-1')
                bytes = res.ok ? (await res.arrayBuffer()).byteLength : 0
                return bytes
              },
              { timeout: 30000 }
            )
            .toBeGreaterThan(0)
          const live = await readdir(loro, { recursive: true })
          const wal = live.find((name) =>
            name.endsWith('ns_' + Buffer.from(workspaceId).toString('hex') + '.sqlite3-wal')
          )
          expect(wal).toBeDefined()
          const walBytes = (await stat(join(loro, wal!))).size
          expect(walBytes).toBeGreaterThan(0)
          console.log({ bytes, walBytes, liveFiles: live.length })
        }
        expect(await invoke('cli.getState')).toMatchObject({
          phase: 'running',
          runtimeOwnership: 'owned',
          runtime: { pid }
        })
        expect(await status()).toMatchObject({ hostControlActive: true, daemonPid: pid })
      } finally {
        const daemon = await readDaemonInfo(dataDir).catch(() => null)
        const enginePath = join(dataDir, 'native-repo', 'v1', 'engine.json')
        const readEngine = () =>
          readFile(enginePath, 'utf8')
            .then((raw) => JSON.parse(raw) as { pid: number; run_id: string })
            .catch(() => null)
        const host = await readEngine()
        try {
          await closeDesktopApp(app)
        } finally {
          for (const id of new Set([electronPid, pid, daemon?.pid]))
            if (id) await expect(async () => assertProcessGone(id)).toPass({ timeout: 15000 })
          // With workspaceMeta falling back to Electron Main IPC, the native
          // host may start during cold-restart UI mount and intentionally
          // outlive the last Electron connection for a minute. Drain this
          // sandbox's host before checkLocks() inspects dataDir.
          if (host) {
            const current = await readEngine()
            if (
              current &&
              host.run_id &&
              current.run_id === host.run_id &&
              current.pid === host.pid
            ) {
              try {
                process.kill(host.pid, 'SIGTERM')
              } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
              }
            }
            await expect(async () => assertProcessGone(host.pid)).toPass({ timeout: 15000 })
          }
        }
      }
      const events = (await readFile(log, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
      const exits = events.filter((event) => !event.observed)
      const observed = events.flatMap((event) => (event.observed ? [event.observed] : []))
      expect(exits).toEqual([{ server: pid, code: 0, signal: null }])
      expect(observed).toEqual(
        expect.arrayContaining([
          'host/auth-token',
          cold ? 'host/kek-unwrap' : 'host/kek-wrap',
          '"shuttingDown":true'
        ])
      )
      await checkLocks(dataDir)
      await noCredentials()
      const violations = (await selfhostJson(serverOrigin + '/__audit/violations', ca)) as unknown[]
      const source = dirname(server.dataDir)
      const audit = await mkdtemp(join(root, 'riverrun-'))
      const files = (await readdir(source)).filter((name) => name.startsWith('riverrun.sqlite'))
      expect(files).toEqual(expect.arrayContaining(['riverrun.sqlite', 'riverrun.sqlite-wal']))
      for (const file of files) await copyFile(join(source, file), join(audit, file))
      const serverHits = await scanDirectoryForCanaries(audit, { today })
      const ns = 'ns_' + Buffer.from(workspaceId).toString('hex') + '.sqlite3'
      const localFiles = await readdir(loro, { recursive: true })
      const db = new DatabaseSync(
        join(
          loro,
          localFiles.find((name) => name.endsWith(ns))!
        ),
        { readOnly: true }
      )
      try {
        const schema = Number(
          db.prepare("SELECT v FROM v2_meta WHERE k = 'schema_version'").get()?.v
        )
        console.log({
          cold,
          exits,
          observed,
          wire: violations.length,
          serverFiles: files,
          serverHits: serverHits.length,
          localFiles: localFiles.length,
          schema,
          pageErrors,
          reactErrors
        })
        expect(schema).toBe(1)
      } finally {
        db.close()
      }
      for (const errors of [violations, serverHits, pageErrors, reactErrors])
        expect(errors).toEqual([])
    }
  } finally {
    await box.close()
  }
})

test('Step 3 Electron DesktopHost serves KEKs and the current Better Auth session to a UDS test peer', async () => {
  const { createDesktop } = await fixture()
  const { listenForDesktopHost } = await import('../src/main/services/app-server-host-peer.mjs')
  const d = await createDesktop({
    binary,
    modules: 'step3',
    attach: async () => ({ endpoint: peer.endpoint, uiToken: 'test-ui' })
  })
  const peer = await listenForDesktopHost(d.box.root)
  try {
    const run = join(d.box.dataDir, 'run')
    await mkdir(run, { recursive: true, mode: 0o700 })
    await writeFile(join(run, 'app-server.host-secret'), randomBytes(32).toString('hex'), {
      mode: 0o600
    })
    await d.launch()
    await expect
      .poll(() => d.invoke('app.getAppServerBridgeStatus'), { timeout: 25000 })
      .toMatchObject({ hostControlActive: true, bridgeReady: true, ownership: 'attached' })
    const serverId = selfhostServerId(d.server.readyInfo.convexUrl)
    const bearer = async (targetOrigin = d.server.readyInfo.convexUrl) => {
      const reply = await peer.request('host/auth-token', {
        serverId,
        targetOrigin,
        forceRefresh: true
      })
      expect(reply.error === undefined).toBe(true)
      return reply.result.token
    }
    expect((await bearer()) === undefined).toBe(true)
    const { email, password } = d.server.readyInfo.testAccount
    const login = await d.invoke<{ data: { token: string } }>('auth.signInWithDevEmailPassword', {
      email,
      password,
      rememberMe: true
    })
    expect(Boolean(login.data.token) && (await bearer()) === login.data.token).toBe(true)
    expect((await bearer('https://evil.example')) === undefined).toBe(true)
    await d.invoke('auth.signOut')
    expect((await bearer()) === undefined).toBe(true)
    const scope = { namespace: randomUUID(), keyId: 'host-kek' }
    const plaintextKekB64 = randomBytes(32).toString('base64')
    const sealed = await peer.request('host/kek-wrap', { ...scope, plaintextKekB64 })
    expect(sealed.result.keyId).toBe(scope.keyId)
    const { wrappedKekB64 } = sealed.result
    expect(typeof wrappedKekB64).toBe('string')
    const opened = await peer.request('host/kek-unwrap', { ...scope, wrappedKekB64 })
    expect(opened.result?.plaintextKekB64 === plaintextKekB64).toBe(true)
    const wrong = await peer.request('host/kek-unwrap', {
      ...scope,
      namespace: randomUUID(),
      wrappedKekB64
    })
    expect(wrong.error?.code).toBe(-32005)
    const invalid = await peer.request('host/kek-unwrap', {
      ...scope,
      wrappedKekB64: randomBytes(60).toString('base64')
    })
    expect(invalid.error?.code).toBe(-32005)
    expect(invalid.result).toBeUndefined()
  } finally {
    try {
      await d.dispose()
    } finally {
      await peer.close()
    }
  }
})

type Desktop = Awaited<ReturnType<typeof import('./e2ee-selfhost-fixture.mts').createDesktop>>
function selfhostServerId(serverOrigin: string) {
  return (
    new URL(serverOrigin).host.replace(/[^a-z0-9]+/g, '-') +
    '-' +
    createHash('sha256').update(serverOrigin).digest('hex').slice(0, 12)
  )
}

async function profile(d: Desktop, dataDir: string) {
  const serverOrigin = d.server.readyInfo.convexUrl
  const res = await fetch(serverOrigin + '/.well-known/lody-configuration')
  expect(res.ok).toBe(true)
  const discovery = await res.json()
  const serverId = selfhostServerId(serverOrigin)
  const scoped = join(dataDir, 'servers', serverId)
  await mkdir(scoped, { recursive: true })
  await writeFile(
    join(dataDir, 'server-profile.json'),
    JSON.stringify({ serverId, serverOrigin, discovery, network: { no_proxy: [] } }),
    { mode: 0o600 }
  )
  await writeFile(join(scoped, 'credentials.json'), JSON.stringify({ token: d.server.cliToken }), {
    mode: 0o600
  })
  return { serverId, serverOrigin, discoveryJson: JSON.stringify(discovery) }
}

test('Step 2 UI attachment coexists with the paired Rust daemon across cold restart', async () => {
  const { createDesktop } = await fixture()
  const { spawnOwned, waitFor, assertProcessGone } = await harness()
  const { AppServerHostControl } = await import('../src/main/services/app-server-host-control.ts')
  const secret = randomBytes(32).toString('hex')
  const d = await createDesktop({
    binary,
    modules: 'step2',
    attach: async () => ({ endpoint, ...(await host.mintUiToken({ ttlMs: 60000 })) })
  })
  const dataDir = join(d.box.root, 'bridge')
  const endpoint = 'unix://' + join(dataDir, 'run', 'app-server.sock')
  const host = new AppServerHostControl({ endpoint, hostSecret: secret })
  try {
    const saved = await profile(d, dataDir)
    const proc = spawnOwned(binary, ['serve', '--data-dir', dataDir, '--host-secret-stdin'], {
      env: { ...d.box.env({ LODY_E2EE_DEV_CUSTODY: '1' }), LODY_DATA_DIR: dataDir },
      stdio: ['pipe', 'ignore', 'inherit']
    })
    d.box.own(async () => {
      try {
        if (proc.child.exitCode === null)
          expect(await host.shutdownServer({ reason: 'user_exit' })).toMatchObject({
            accepted: true,
            shuttingDown: true
          })
        await expect.poll(() => proc.child.exitCode, { timeout: 10000 }).toBe(0)
        expect(await proc.exited).toEqual({ code: 0, signal: null })
      } finally {
        host.close()
        await proc.stop()
        assertProcessGone(proc.pid!)
      }
    })
    proc.child.stdin!.end(secret + '\n')
    await waitFor(
      async () => (await stat(endpoint.slice(7)).catch(() => null))?.isSocket() || undefined
    )
    expect(await host.switchProfile(saved)).toMatchObject({ serverId: saved.serverId })
    const check = async () => {
      const status = await d.invoke<AppServerBridgeStatus>('app.getAppServerBridgeStatus')
      console.log(status)
      expect(status).toMatchObject({
        cutoverEnabled: true,
        active: true,
        bridgeReady: true,
        hostControlActive: false,
        ownership: 'attached',
        modules: { workspaceMeta: true, roostSessions: true, todayBridge: true, e2eeRuntime: false }
      })
    }
    const prompt = await d.canary('prompt')
    const reply = await d.canary('reply')
    const note = await d.canary('today')
    const workspaceId = await d.setup()
    await check()
    await d.configure()
    const barrier = join(d.box.root, 'release-turn')
    await d.page
      .locator('[data-keyboard-nav="composer"]')
      .fill('[MARK:' + prompt + '] [SCRIPTED:HOLD:' + barrier + ']', { timeout: 15000 })
    await d.page.getByRole('button', { name: 'Send', exact: true }).click({ timeout: 10000 })
    await expect(d.page.getByText('Hold started.', { exact: true })).toBeVisible({ timeout: 30000 })
    const pending = join(barrier, 'reply.tmp')
    await writeFile(pending, reply)
    await rename(pending, join(barrier, 'release'))
    await expect(d.page.getByText('Hold released: ' + reply)).toBeVisible({ timeout: 20000 })
    await expect(d.page.getByRole('button', { name: 'Stop', exact: true })).toBeHidden()
    const events = async () =>
      (await readFile(d.server.acpEventLogPath, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
    await expect
      .poll(events)
      .toContainEqual(
        expect.objectContaining({ event: 'prompt-end', marker: prompt, stop_reason: 'end_turn' })
      )
    const path = new URL(d.page.url()).hash.slice(1)
    const id = path.split('?')[0].split('/').at(-1)!
    await d.waitForStream(workspaceId + ':s:' + id)
    const navigate = async (to: string) =>
      d.page.evaluate((path) => Reflect.get(window, '__LODY_E2E_BRIDGE__').navigate(path), to)
    const today = '/desktop-core/today'
    await navigate(today)
    const section = d.page.locator('[data-today-date]').first()
    await section.locator('[data-today-bullet]').first().locator('..').click({ timeout: 10000 })
    await section.getByRole('textbox').pressSequentially(note, { timeout: 10000 })
    await section.getByRole('textbox').press('Enter')
    expect(await d.invoke('nativeWorkspaceMeta.ownsTodayPages', { workspaceId })).toBe(true)
    await d.waitForStream(
      [
        workspaceId,
        'td',
        d.server.readyInfo.testAccount.userId,
        await section.getAttribute('data-today-date')
      ].join(':')
    )
    await scanAppServerStore(d, dataDir, { prompt, reply, note })
    await d.restart(workspaceId)
    await check()
    await navigate(path)
    for (const text of [prompt, reply])
      await expect(d.page.getByText(text, { exact: false }).first()).toBeVisible({ timeout: 20000 })
    await navigate(today)
    await expect(d.page.getByText(note, { exact: true })).toBeVisible({ timeout: 20000 })
    await d.page.addInitScript(() => {
      window.addEventListener('message', (event) => {
        if (event.source !== window) return
        event.ports[0]?.addEventListener('message', ({ data }) => {
          const ws = data?.result?.reply?.data
          if (data?.type === 'rpc-response' && ws?.workspaceId && 'activeWorkspace' in ws)
            Reflect.set(window, '__cutoverWorkspace', ws.workspaceId)
        })
      })
    })
    await d.page.reload()
    await expect
      .poll(() => d.page.evaluate(() => Reflect.get(window, '__cutoverWorkspace')), {
        timeout: 15000
      })
      .toBe(workspaceId)
    await expect(d.page.getByText(note, { exact: true })).toBeVisible({ timeout: 20000 })
    await scanAppServerStore(d, dataDir, { prompt, reply, note })
  } finally {
    await d.dispose()
  }
})

async function scanAppServerStore(d: Desktop, dataDir: string, canaries: Record<string, string>) {
  const { scanDirectoryForCanaries } = await harness()
  const target = await mkdtemp(join(d.box.root, 'app-server-audit-'))
  const files = (await readdir(dataDir, { recursive: true })).filter((file) =>
    /\.(sqlite3?|db)(-shm|-wal)?$/.test(file)
  )
  expect(files).toContain('e2ee.sqlite3')
  for (const file of files) {
    await mkdir(dirname(join(target, file)), { recursive: true })
    await copyFile(join(dataDir, file), join(target, file))
  }
  const hits = await scanDirectoryForCanaries(target, canaries)
  console.log({ appServerDatabasesAndSidecars: files.length, hits })
  expect(hits).toEqual([])
}
