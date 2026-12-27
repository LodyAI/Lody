import { execFileSync } from 'node:child_process'
import { randomBytes, randomUUID, createHash } from 'node:crypto'
import { mkdir, mkdtemp, writeFile, readFile, stat, readdir, copyFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { request } from 'node:https'
import { DatabaseSync } from 'node:sqlite'
import { _electron, test, expect, type Page } from '../../../e2e/node_modules/@playwright/test'

const cliReq = createRequire(resolve(__dirname, '../../cli/package.json'))
const { LoroDoc } = cliReq('loro-crdt')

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

interface PageBridgeState {
  port?: MessagePort
  ready: Promise<MessagePort>
  pending: Map<string, { resolve: (data: unknown) => void; reject: (err: Error) => void }>
  notifications: Set<(data: Record<string, unknown>) => void>
}

async function ensurePageBridge(page: Page): Promise<void> {
  await page.evaluate(() => {
    const key = '__lodyE2eeCutoverBridge'
    if (Reflect.get(window, key)) return
    const pending = new Map<
      string,
      { resolve: (data: unknown) => void; reject: (err: Error) => void }
    >()
    const notifications = new Set<(data: Record<string, unknown>) => void>()
    const state: PageBridgeState = {
      ready: Promise.resolve(undefined as unknown as MessagePort),
      pending,
      notifications
    }
    state.ready = new Promise<MessagePort>((resolveReady, rejectReady) => {
      const nonce = crypto.randomUUID()
      let settled = false
      const cleanup = () => {
        clearTimeout(deadline)
        window.removeEventListener('message', receive)
      }
      const failAll = (err: Error) => {
        cleanup()
        if (!settled) {
          settled = true
          rejectReady(err)
        }
        if (Reflect.get(window, key) === state) {
          Reflect.deleteProperty(window, key)
        }
        state.port?.close()
        for (const waiter of pending.values()) waiter.reject(err)
        pending.clear()
      }
      const deadline = setTimeout(() => {
        failAll(new Error('Step 3 bridge ready deadline exceeded'))
      }, 30000)
      function receive(event: MessageEvent) {
        if (event.source !== window || event.data !== nonce || !event.ports.length) return
        window.removeEventListener('message', receive)
        const port = event.ports[0]!
        state.port = port
        port.onmessage = ({ data }) => {
          if (!data || typeof data !== 'object') return
          if (data.type === 'ready') {
            if (!settled) {
              settled = true
              clearTimeout(deadline)
              resolveReady(port)
            }
            return
          }
          if (data.type === 'rpc-notification') {
            for (const listener of [...notifications]) {
              listener(data)
            }
            return
          }
          if (data.type === 'rpc-response' && typeof data.id === 'string') {
            const waiter = pending.get(data.id)
            if (!waiter) return
            pending.delete(data.id)
            if (data.error) {
              waiter.reject(new Error(data.error.message))
            } else {
              waiter.resolve(data.result?.reply?.data)
            }
          }
        }
        port.onmessageerror = () => {
          failAll(new Error('Step 3 bridge port message error'))
        }
      }
      window.addEventListener('message', receive)
      Reflect.get(window, 'ipc').acquireBridgePort(nonce)
    })
    Reflect.set(window, key, state)
  })
}

async function execute<T = unknown>(page: Page, command: Record<string, unknown>): Promise<T> {
  await ensurePageBridge(page)
  return page.evaluate(async (command) => {
    const state = Reflect.get(window, '__lodyE2eeCutoverBridge') as PageBridgeState
    const port = await state.ready
    const id = crypto.randomUUID()
    return await new Promise<T>((resolve, reject) => {
      const deadline = setTimeout(() => {
        state.pending.delete(id)
        reject(new Error('Step 3 RPC deadline exceeded for ' + command.action))
      }, 30000)
      state.pending.set(id, {
        resolve: (data) => {
          clearTimeout(deadline)
          resolve(data as T)
        },
        reject: (err) => {
          clearTimeout(deadline)
          reject(new Error(command.action + ': ' + err.message))
        }
      })
      port.postMessage({
        type: 'rpc-request',
        id,
        method: 'client/execute',
        params: { command }
      })
    })
  }, command)
}

async function openDocSnapshot(page: Page, workspaceId: string, docId: string): Promise<Buffer> {
  await ensurePageBridge(page)
  const obsId = randomUUID()
  const base64 = await page.evaluate(
    async ({ workspaceId, docId, obsId }) => {
      const state = Reflect.get(window, '__lodyE2eeCutoverBridge') as PageBridgeState
      const port = await state.ready
      const id = crypto.randomUUID()
      return await new Promise<string>((resolve, reject) => {
        let snapshotB64: string | null = null
        let openDone = false
        let released = false
        const cleanup = () => {
          clearTimeout(deadline)
          state.pending.delete(id)
          state.notifications.delete(onNotification)
        }
        const maybeFinish = () => {
          if (!openDone || snapshotB64 === null || released) return
          released = true
          cleanup()
          port.postMessage({
            type: 'rpc-request',
            id: id + ':release',
            method: 'client/execute',
            params: {
              command: {
                domain: 'extended',
                namespace: 'desktopWorkspace',
                action: 'release',
                schema_version: 1,
                payload: { observationId: obsId }
              }
            }
          })
          resolve(snapshotB64)
        }
        const onNotification = (data: Record<string, unknown>) => {
          const params = data.params as
            | {
                channel?: string
                payload?: {
                  observationId?: string
                  event?: { kind?: string; file?: { $bytes?: string } }
                }
              }
            | undefined
          if (
            data.method === 'desktop-workspace/event' &&
            params?.channel === 'doc' &&
            params.payload?.observationId === obsId &&
            params.payload?.event?.kind === 'snapshot' &&
            typeof params.payload?.event?.file?.$bytes === 'string'
          ) {
            snapshotB64 = params.payload.event.file.$bytes
            maybeFinish()
          }
        }
        const deadline = setTimeout(() => {
          cleanup()
          reject(new Error('Step 3 openDoc deadline exceeded for ' + docId))
        }, 30000)
        state.notifications.add(onNotification)
        state.pending.set(id, {
          resolve: () => {
            openDone = true
            maybeFinish()
          },
          reject: (err) => {
            cleanup()
            reject(new Error('openDoc: ' + err.message))
          }
        })
        port.postMessage({
          type: 'rpc-request',
          id,
          method: 'client/execute',
          params: {
            command: {
              domain: 'extended',
              namespace: 'desktopWorkspace',
              action: 'openDoc',
              schema_version: 1,
              payload: { workspaceId, docId, observationId: obsId }
            }
          }
        })
      })
    },
    { workspaceId, docId, obsId }
  )
  return Buffer.from(base64, 'base64')
}

async function selfhostJson(
  url: string,
  ca: Buffer,
  body?: unknown,
  extraHeaders?: Record<string, string>
) {
  return new Promise<unknown>((resolve, reject) => {
    const req = request(
      url,
      {
        ca,
        method: body ? 'POST' : 'GET',
        headers: { 'content-type': 'application/json', ...extraHeaders }
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('error', reject)
        res.on('end', () => {
          try {
            if (body) {
              expect([200, 201]).toContain(res.statusCode)
            } else {
              expect(res.statusCode).toBe(200)
            }
            resolve(JSON.parse(Buffer.concat(chunks).toString()))
          } catch (error) {
            reject(error)
          }
        })
      }
    )
    req.on('error', reject)
    req.end(body !== undefined ? JSON.stringify(body) : undefined)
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

test('Rust engine creates, syncs and reopens an encrypted Today page through the renderer bridge', async () => {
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
          LODY_APP_SERVER_BIN: binary,
          LODY_E2E_SELFHOST_URL: serverOrigin,
          LODY_E2E_SELFHOST_SITE_URL: siteUrl,
          LODY_E2E_SELFHOST_WORKER_URL: workerUrl,
          LODY_E2E_CA_CERT: caCertPath!,
          SSL_CERT_FILE: caCertPath!,
          LODY_CLI_RUNTIME: 'rust-strict',
          LODY_RUST_CLI_BIN: process.env.LODY_RUST_CLI_BIN ?? join(dirname(binary), 'lody'),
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
          serverInstanceId: expect.stringMatching(/\S/)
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
        await expect(
          execute(page, { domain: 'auth', action: 'current_token_status' })
        ).rejects.toThrow()
        await expect(
          execute(page, {
            domain: 'workspace',
            action: 'attach',
            workspace_id: workspaceId || 'ws-forbidden'
          })
        ).rejects.toThrow()
        await expect(
          execute(page, {
            domain: 'extended',
            namespace: 'today',
            action: 'open_page',
            schema_version: 1,
            payload: {}
          })
        ).rejects.toThrow()
        if (cold) {
          await execute(page, {
            domain: 'e2ee',
            action: 'desktop_open',
            workspace_id: workspaceId,
            payload: {}
          })
        } else {
          const requestId = randomUUID()
          const { genesisHashHex, ...intent } = await execute<{
            genesisHashHex: string
            requestId: string
          }>(page, {
            domain: 'e2ee',
            action: 'desktop_prepare_creation',
            workspace_id: '__account__',
            payload: {
              accountId: userId,
              name: 'Step 3 Vault',
              slug: 'step-3-vault',
              requestId
            }
          })
          const {
            data: { token }
          } = (await invoke('auth.convexToken')) as { data: { token: string } }
          const receipt = (await selfhostJson(
            serverOrigin + '/api/action',
            ca,
            {
              path: 'e2eeWorkspaces:create',
              args: [{ ...intent, developerMode: true }],
              format: 'json'
            },
            { authorization: 'Bearer ' + token }
          )) as {
            status: string
            value: { workspaceId: string }
          }
          expect(receipt.status).toBe('success')
          workspaceId = receipt.value.workspaceId
          expect(workspaceId).toMatch(/\S/)
          await execute(page, {
            domain: 'e2ee',
            action: 'desktop_record_created',
            workspace_id: workspaceId,
            payload: { requestId, genesisHash: genesisHashHex }
          })
          await execute(page, {
            domain: 'e2ee',
            action: 'desktop_open',
            workspace_id: workspaceId,
            payload: {}
          })
        }
        const state = (await execute(page, {
          domain: 'e2ee',
          action: 'desktop_status',
          workspace_id: workspaceId,
          payload: {}
        })) as {
          epoch: number
          hasCurrentKey: boolean
          writeEpoch: number | null
        }
        console.log({
          cold,
          pid,
          epoch: state.epoch,
          hasCurrentKey: state.hasCurrentKey,
          writeEpoch: state.writeEpoch
        })
        expect(state).toMatchObject({
          workspaceId,
          epoch: 0,
          hasCurrentKey: true,
          writeEpoch: 0
        })
        const custody = join(dataDir, 'desktop-host-e2e-v1')
        const sealed = (await readdir(custody)).filter((name) => name.endsWith('.sealed'))
        expect(sealed.length).toBeGreaterThan(0)
        for (const name of sealed) expect((await stat(join(custody, name))).size).toBe(60)
        const dw = (action: string, payload: Record<string, unknown>) =>
          execute(page, {
            domain: 'extended',
            namespace: 'desktopWorkspace',
            action,
            schema_version: 1,
            payload
          })
        expect(await dw('available', { workspaceId })).toBe(true)
        expect(await dw('ownsTodayPages', { workspaceId })).toBe(true)
        const todayDocId = 'today-' + encodeURIComponent(userId) + '-' + date
        const snap = await openDocSnapshot(page, workspaceId, todayDocId)
        const doc = new LoroDoc()
        if (snap.byteLength > 0) doc.import(snap)
        if (cold) {
          expect(doc.getText('body').toString()).toContain(today)
        } else {
          doc.getText('body').insert(0, today)
          const update: Uint8Array = doc.export({ mode: 'update' })
          await dw('commitDoc', {
            workspaceId,
            docId: todayDocId,
            updates: [{ $bytes: Buffer.from(update).toString('base64') }]
          })
          await dw('waitForContentRemote', { workspaceId, timeoutMs: 30000 })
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

test('Electron DesktopHost serves KEKs and the current Better Auth session to a UDS test peer', async () => {
  const { createDesktop } = await fixture()
  const { listenForDesktopHost } =
    await import('../src/main/services/app-server-host-peer-test-helpers.mjs')
  const d = await createDesktop({
    binary,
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

test('Electron LODY_DESKTOP_APP_SERVER=1 handles Set-Better-Auth-Cookie-only servers and migrates legacy better-auth_cookie', async () => {
  test.setTimeout(300000)
  const { channel } = await import('node:diagnostics_channel')
  const { createDesktop } = await fixture()
  const { listenForDesktopHost } =
    await import('../src/main/services/app-server-host-peer-test-helpers.mjs')
  const d = await createDesktop(
    {
      binary,
      attach: async () => ({ endpoint: peer.endpoint, uiToken: 'test-ui' })
    },
    { mirrorCrossDomainCookiesOnly: true }
  )
  const peer = await listenForDesktopHost(d.box.root)
  const port = Number(new URL(d.server.readyInfo.convexUrl).port)
  const authRequests: Array<{
    method: string
    path: string
    hasCookie: boolean
    hasBetterAuthCookie: boolean
    statusCode: number | undefined
    responseSetCookie: string | undefined
    responseBetterAuthCookie: string | undefined
  }> = []
  const requests = channel('http.server.request.start')
  const observe = (event: unknown) => {
    const { request, response } = event as {
      request: import('node:http').IncomingMessage
      response: import('node:http').ServerResponse
    }
    if (request.socket.localPort !== port) return
    const method = (request.method ?? 'GET').toUpperCase()
    if (method === 'OPTIONS') return
    const path = new URL(request.url ?? '/', d.server.readyInfo.convexUrl).pathname
    if (!path.startsWith('/api/auth/')) return
    const entry = {
      method,
      path,
      hasCookie: request.headers.cookie !== undefined,
      hasBetterAuthCookie: request.headers['better-auth-cookie'] !== undefined,
      statusCode: undefined as number | undefined,
      responseSetCookie: undefined as string | undefined,
      responseBetterAuthCookie: undefined as string | undefined
    }
    authRequests.push(entry)
    response.once('finish', () => {
      entry.statusCode = response.statusCode
      const sc = response.getHeader('set-cookie')
      const sbac = response.getHeader('set-better-auth-cookie')
      entry.responseSetCookie = sc === undefined ? undefined : String(sc)
      entry.responseBetterAuthCookie = sbac === undefined ? undefined : String(sbac)
    })
  }
  requests.subscribe(observe)

  const configPath = join(d.box.root, 'profile', 'config.json')
  const readConfig = async () =>
    JSON.parse(await readFile(configPath, 'utf8')) as Record<string, unknown>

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
    const requestAuthToken = async () => {
      const reply = await peer.request('host/auth-token', {
        serverId,
        targetOrigin: d.server.readyInfo.convexUrl
      })
      expect(reply.error).toBeUndefined()
      return reply.result
    }

    // Signed out: host/auth-token returns {} and zero /api/auth/ requests hit the server.
    expect(await requestAuthToken()).toEqual({})
    expect(authRequests).toEqual([])

    const { email, password, userId } = d.server.readyInfo.testAccount
    const login = await d.invoke<{ data: { token: string; user: { id: string } } }>(
      'auth.signInWithDevEmailPassword',
      { email, password, rememberMe: true }
    )
    expect(login.data.user.id).toBe(userId)
    expect(login.data.token).toMatch(/\S/)

    const signInHit = authRequests.find((r) => r.path === '/api/auth/sign-in/email')
    expect(signInHit).toBeDefined()
    expect(signInHit?.hasCookie).toBe(false)
    expect(signInHit?.hasBetterAuthCookie).toBe(false)
    expect(signInHit?.responseSetCookie).toBeUndefined()
    expect(signInHit?.responseBetterAuthCookie).toContain('better-auth.session_token=')

    // Repeated host/auth-token reads return the session token without oscillating accountEpoch.
    const statusBefore = await d.invoke<{ accountEpoch: number }>('app.getAppServerBridgeStatus')
    for (let i = 0; i < 3; i += 1) {
      expect(await requestAuthToken()).toMatchObject({ token: login.data.token, userId })
    }
    const statusAfter = await d.invoke<{ accountEpoch: number }>('app.getAppServerBridgeStatus')
    expect(statusAfter.accountEpoch).toBe(statusBefore.accountEpoch)
    const getSessionHits = authRequests.filter((r) => r.path === '/api/auth/get-session')
    expect(getSessionHits.length).toBeGreaterThan(0)
    for (const hit of getSessionHits) {
      expect(hit.hasCookie).toBe(false)
      expect(hit.hasBetterAuthCookie).toBe(true)
    }

    // Signed-in non-GET request must travel via Better-Auth-Cookie (not Cookie) so Origin: null does not 403.
    const updated = await d.invoke<{
      data?: { status?: boolean; user?: { name?: string } }
      error?: unknown
    }>('auth.updateUser', { name: 'Bug020 Updated' })
    expect(updated.error).toBeNull()
    expect(updated.data?.user?.name).toBe('Bug020 Updated')
    const updateHit = authRequests.find(
      (r) => r.method === 'POST' && r.path === '/api/auth/update-user'
    )
    expect(updateHit).toMatchObject({
      statusCode: 200,
      hasCookie: false,
      hasBetterAuthCookie: true
    })

    // Conf stores dot-notation `better-auth.cookie` nested at config['better-auth'].cookie.
    const afterSignInConfig = await readConfig()
    const nestedBetterAuth = afterSignInConfig['better-auth'] as Record<string, unknown> | undefined
    expect(typeof nestedBetterAuth?.cookie).toBe('string')
    expect(afterSignInConfig['better-auth_cookie']).toBeUndefined()

    // Cold restart preserves host/auth-token without signing in again.
    await d.close()
    await d.launch()
    await expect
      .poll(() => d.invoke('app.getAppServerBridgeStatus'), { timeout: 25000 })
      .toMatchObject({ hostControlActive: true, bridgeReady: true, ownership: 'attached' })
    expect(await requestAuthToken()).toMatchObject({ token: login.data.token, userId })

    // Legacy TS -> Rust upgrade: keep offline identity, replace encrypted cookie with plaintext better-auth_cookie.
    await d.close()
    const beforeLegacy = await readConfig()
    const migratedSeed: Record<string, unknown> = {
      ...(beforeLegacy['lody-e2ee'] ? { 'lody-e2ee': beforeLegacy['lody-e2ee'] } : {}),
      'better-auth_cookie': JSON.stringify({
        'better-auth.session_token': {
          value: login.data.token,
          expires: new Date(Date.now() + 3_600_000).toISOString()
        }
      }),
      'better-auth_session_data': '{}'
    }
    await writeFile(configPath, `${JSON.stringify(migratedSeed, null, 2)}\n`, 'utf8')

    await d.launch()
    await expect
      .poll(() => d.invoke('app.getAppServerBridgeStatus'), { timeout: 25000 })
      .toMatchObject({ hostControlActive: true, bridgeReady: true, ownership: 'attached' })
    expect(await requestAuthToken()).toMatchObject({ token: login.data.token, userId })

    const afterMigrationConfig = await readConfig()
    const migratedBetterAuth = afterMigrationConfig['better-auth'] as
      | Record<string, unknown>
      | undefined
    expect(typeof migratedBetterAuth?.cookie).toBe('string')
    expect(afterMigrationConfig['better-auth_cookie']).toBeUndefined()
    expect(afterMigrationConfig['better-auth_session_data']).toBeUndefined()

    await d.invoke('auth.signOut')
    const signOutHit = authRequests.find(
      (r) => r.method === 'POST' && r.path === '/api/auth/sign-out'
    )
    expect(signOutHit).toMatchObject({
      statusCode: 200,
      hasCookie: false,
      hasBetterAuthCookie: true
    })
    const postSignOutSessionRes = await fetch(
      `${d.server.readyInfo.convexUrl}/api/auth/get-session`,
      {
        headers: { authorization: `Bearer ${login.data.token}` }
      }
    )
    expect(postSignOutSessionRes.status).toBe(200)
    expect(await postSignOutSessionRes.json()).toBeNull()
    expect(await requestAuthToken()).toEqual({})
  } finally {
    requests.unsubscribe(observe)
    try {
      await d.dispose()
    } finally {
      await peer.close()
    }
  }
})

type Desktop = Awaited<ReturnType<typeof import('./e2ee-selfhost-fixture.mts').createDesktop>>

test('Rust engine owns all Loro Streams traffic for encrypted and plaintext cloud workspaces', async () => {
  const { createDesktop } = await fixture()
  const d = await createDesktop({ binary })
  const riverrunOrigin = d.server.riverrunOrigin
  const rendererStreamRequests: string[] = []
  const rendererStreamWebSockets: string[] = []
  const isStreamsUrl = (raw: string) =>
    raw.startsWith(riverrunOrigin) || /(?:^|\/)ds\//.test(raw) || raw.includes('streams-api')
  const attachNetworkWatch = () => {
    d.page.on('request', (req) => {
      const url = req.url()
      if (isStreamsUrl(url)) rendererStreamRequests.push(`${req.method()} ${url}`)
    })
    d.page.on('websocket', (ws) => {
      const url = ws.url()
      if (isStreamsUrl(url)) rendererStreamWebSockets.push(url)
    })
  }
  const bridge = <T>(method: string, ...args: unknown[]): Promise<T> =>
    d.page.evaluate(
      ({ method, args }) => Reflect.get(window, '__LODY_E2E_BRIDGE__')[method](...args),
      { method, args }
    ) as Promise<T>
  const noCredentials = async () =>
    expect(
      (await readdir(d.box.dataDir, { recursive: true })).filter((file) =>
        file.endsWith('credentials.json')
      )
    ).toEqual([])

  try {
    const {
      convexUrl: url,
      workspaceId: plainWsId,
      workspaceSlug: plainSlug,
      testAccount: { email, password, userId }
    } = d.server.readyInfo

    await d.launch()
    attachNetworkWatch()
    const login = await d.invoke<{ data: { user: { id: string } } }>(
      'auth.signInWithDevEmailPassword',
      { email, password, rememberMe: true }
    )
    expect(login.data?.user.id).toBe(userId)
    await noCredentials()

    // 1. E2EE workspace: create, pair local daemon, open in real UI, exercise presence + encrypted RPC.
    const {
      data: { token }
    } = await d.invoke<{ data: { token: string } }>('auth.convexToken')
    const { genesisHashHex, ...intent } = await d.invoke<{
      genesisHashHex: string
      requestId: string
    }>('e2ee.prepareCreation', {
      accountId: userId,
      name: 'Streams Cutover Vault',
      slug: 'streams-cutover',
      requestId: randomUUID()
    })
    const createdRes = await fetch(url + '/api/action', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      body: JSON.stringify({
        path: 'e2eeWorkspaces:create',
        args: [{ ...intent, developerMode: true }],
        format: 'json'
      })
    })
    const receipt = (await createdRes.json()) as {
      status: string
      value: { workspaceId: string }
    }
    expect(receipt.status).toBe('success')
    const e2eeWsId = receipt.value.workspaceId
    await d.invoke('e2ee.recordCreated', {
      workspaceId: e2eeWsId,
      requestId: intent.requestId,
      genesisHash: genesisHashHex
    })
    await d.invoke('e2ee.open', e2eeWsId)
    expect(await d.invoke('nativeWorkspaceMeta.available', { workspaceId: e2eeWsId })).toBe(true)
    const material = await d.invoke<{ pairingSessionId: string }>(
      'e2ee.prepareLocalAgent',
      e2eeWsId
    )
    expect(
      await d.invoke('e2ee.admitLocalAgent', e2eeWsId, material.pairingSessionId)
    ).toMatchObject({ admitted: true })
    await expect
      .poll(
        async () =>
          (await d.invoke<{ runtime?: { e2ee?: { workspaces?: unknown[] } } }>('cli.getState'))
            .runtime?.e2ee?.workspaces ?? [],
        { timeout: 25000 }
      )
      .toContainEqual(expect.objectContaining({ workspaceId: e2eeWsId, state: 'unlocked' }))
    await d.invoke('auth.setActive', { organizationId: e2eeWsId })
    await d.presetPage()
    await d.page.waitForFunction(
      () => Reflect.get(window, '__LODY_E2E_BRIDGE__')?.getState().runtimeReady
    )
    await bridge('navigate', '/streams-cutover/chat')
    await expect
      .poll(() => bridge('getState'), { timeout: 20000 })
      .toMatchObject({ workspaceId: e2eeWsId, runtimeReady: true })

    expect(
      await d.invoke('nativeWorkspaceMeta.waitForContentRemote', {
        workspaceId: e2eeWsId,
        timeoutMs: 15000
      })
    ).toBe(true)
    const e2eeObsId = randomUUID()
    const e2eePresence = await d.invoke<{ syncState: string }>(
      'nativeWorkspaceMeta.observeEphemeral',
      {
        workspaceId: e2eeWsId,
        observationId: e2eeObsId,
        channel: 'presence'
      }
    )
    expect(e2eePresence.syncState).toBe('synced')
    await d.invoke('nativeWorkspaceMeta.setEphemeral', {
      workspaceId: e2eeWsId,
      channel: 'presence',
      key: `desktop:${encodeURIComponent(userId)}:e2e-cutover`,
      value: {
        kind: 'desktop-foreground',
        userId,
        instanceId: 'e2e-cutover',
        updatedAt: Date.now()
      }
    })
    await d.invoke('nativeWorkspaceMeta.release', { observationId: e2eeObsId })
    expect(await d.invoke('nativeWorkspaceMeta.warmEncryptedRpc', { workspaceId: e2eeWsId })).toBe(
      true
    )
    const machineId = (await d.invoke<{ runtime?: { machineId?: string } }>('cli.getState')).runtime
      ?.machineId
    expect(machineId).toMatch(/\S/)
    const pingRes = await d.invoke<{ response?: { ok?: boolean } }>(
      'nativeWorkspaceMeta.sendEncryptedFeatureRpc',
      {
        workspaceId: e2eeWsId,
        requestId: randomBytes(16).toString('hex'),
        request: {
          workspaceId: e2eeWsId,
          machineId,
          method: 'machine/ping',
          params: {}
        },
        timeoutMs: 15000
      }
    )
    expect(pingRes.response?.ok).toBe(true)

    // 2. Plaintext cloud workspace (still with zero credentials.json on disk):
    //    presence and plaintext RPC go through lody-app-server using host auth token exchange.
    await noCredentials()
    await d.invoke('auth.setActive', { organizationId: plainWsId })
    await bridge('navigate', `/${plainSlug}/chat`)
    await expect
      .poll(() => bridge('getState'), { timeout: 20000 })
      .toMatchObject({ workspaceId: plainWsId, runtimeReady: true })
    expect(
      await d.invoke('nativeWorkspaceMeta.waitForContentRemote', {
        workspaceId: plainWsId,
        timeoutMs: 15000
      })
    ).toBe(true)
    const plainObsId = randomUUID()
    const plainPresence = await d.invoke<{ syncState: string }>(
      'nativeWorkspaceMeta.observeEphemeral',
      {
        workspaceId: plainWsId,
        observationId: plainObsId,
        channel: 'presence'
      }
    )
    expect(plainPresence.syncState).toBe('synced')
    await d.invoke('nativeWorkspaceMeta.release', { observationId: plainObsId })

    const reqStreamId = `${plainWsId}:rpc:req:e2e-cutover`
    const resStreamId = `${plainWsId}:rpc:res:e2e-cutover`
    await d.invoke('nativeWorkspaceMeta.ensurePlaintextRpcStream', {
      workspaceId: plainWsId,
      streamId: reqStreamId
    })
    await d.invoke('nativeWorkspaceMeta.appendPlaintextRpcRequest', {
      workspaceId: plainWsId,
      streamId: reqStreamId,
      payload: { workspaceId: plainWsId, id: 'cutover-ping', method: 'machine/ping' }
    })
    const plainRpcObsId = randomUUID()
    await d.invoke('nativeWorkspaceMeta.observePlaintextRpcResponse', {
      workspaceId: plainWsId,
      observationId: plainRpcObsId,
      streamId: resStreamId,
      offset: '-1'
    })
    await d.invoke('nativeWorkspaceMeta.release', { observationId: plainRpcObsId })

    await expect
      .poll(
        async () => {
          const res = await fetch(
            `${riverrunOrigin}/ds/lody/${encodeURIComponent(reqStreamId)}?offset=-1`
          )
          return res.ok ? (await res.text()).includes('cutover-ping') : false
        },
        { timeout: 15000 }
      )
      .toBe(true)

    expect(rendererStreamRequests).toEqual([])
    expect(rendererStreamWebSockets).toEqual([])
    await noCredentials()
  } finally {
    await d.dispose()
  }
})

function selfhostServerId(serverOrigin: string) {
  return (
    new URL(serverOrigin).host.replace(/[^a-z0-9]+/g, '-') +
    '-' +
    createHash('sha256').update(serverOrigin).digest('hex').slice(0, 12)
  )
}
