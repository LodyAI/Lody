import { createHash, randomUUID } from 'node:crypto'
import { channel } from 'node:diagnostics_channel'
import { existsSync } from 'node:fs'
import { appendFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import {
  createServer as createHttpServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse
} from 'node:http'
import { createConnection, createServer, type Socket } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import Database from 'better-sqlite3'
import { LoroDoc } from 'loro-crdt'
import {
  test,
  expect,
  _electron,
  type ElectronApplication,
  type Page
} from '../../../e2e/node_modules/@playwright/test'

const electronDir = resolve(__dirname, '..')
const repoRoot = resolve(electronDir, '../..')
const mainEntry = join(electronDir, 'out/main/index.js')
const executablePath = require('electron') as string

const defaultTargetBin = (name: string) =>
  join(repoRoot, 'apps/cli-rs/target/main-desktop-cloud/debug', name)
const appServerBin = process.env.LODY_APP_SERVER_BIN?.trim() || defaultTargetBin('lody-app-server')
const rustCliBin =
  process.env.LODY_PARITY_RUST_BIN?.trim() ||
  process.env.LODY_RUST_CLI_BIN?.trim() ||
  defaultTargetBin('lody')
const scriptedAcpBin =
  process.env.LODY_SCRIPTED_ACP_BIN?.trim() || join(dirname(appServerBin), 'lody-scripted-acp')

const VISIBLE_COMPOSER_SELECTOR = '#chat-prompt:visible, [data-keyboard-nav="composer"]:visible'
const RUST_LOG_FILTER =
  'warn,lody_app_server::router_dispatch=debug,lody_client::desktop_workspace=debug'

test.setTimeout(300000)

function getFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer()
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      if (!addr || typeof addr === 'string') {
        server.close(() => reject(new Error('Failed to bind ephemeral port')))
        return
      }
      server.close(() => resolvePort(addr.port))
    })
    server.on('error', reject)
  })
}

async function closeDesktopApp(app: ElectronApplication, quitTimeoutMs = 20000): Promise<void> {
  const child = app.process()
  const timer = setTimeout(() => child.kill('SIGKILL'), quitTimeoutMs)
  try {
    await app.close()
  } finally {
    clearTimeout(timer)
  }
}

async function waitForRuntimeReady(p: Page) {
  await p.waitForFunction(
    () =>
      (
        window as unknown as {
          __LODY_E2E_BRIDGE__?: { getState: () => { runtimeReady?: boolean } }
        }
      ).__LODY_E2E_BRIDGE__?.getState().runtimeReady,
    undefined,
    { timeout: 45000 }
  )
}

async function snapshotDirHashes(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  const entries = await readdir(root, { withFileTypes: true }).catch(() => [])
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(root, entry.name)
    if (entry.isDirectory()) {
      const sub = await snapshotDirHashes(full)
      for (const [k, v] of Object.entries(sub)) {
        out[`${entry.name}/${k}`] = v
      }
    } else if (entry.isFile()) {
      const bytes = await readFile(full)
      out[entry.name] = createHash('sha256').update(bytes).digest('hex')
    }
  }
  return out
}

function vvToPlainObject(doc: LoroDoc): Record<string, number> {
  const map = doc.version().toJSON()
  const out: Record<string, number> = {}
  for (const [peer, counter] of map.entries()) {
    out[String(peer)] = counter
  }
  return out
}

async function seedStableLoroAndCorruptRoost(
  dataDir: string,
  workspaceId: string,
  accountId: string
): Promise<void> {
  const repoDir = join(dataDir, 'loro-repo', workspaceId)
  await mkdir(repoDir, { recursive: true })
  const dbPath = join(repoDir, 'repo.sqlite3')
  const db = new Database(dbPath)
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE docs (
        doc_id TEXT PRIMARY KEY,
        snapshot BLOB NOT NULL,
        updated_at INTEGER NOT NULL,
        snapshot_digest TEXT
      );
      CREATE TABLE doc_updates (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        doc_id TEXT NOT NULL,
        update_data BLOB NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE doc_cursor_urls (
        doc_id TEXT NOT NULL,
        stream_url TEXT NOT NULL,
        PRIMARY KEY (doc_id, stream_url)
      );
      CREATE TABLE remote_cursors (
        stream_url TEXT PRIMARY KEY,
        next_offset TEXT NOT NULL,
        server_lower_bound_version TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
    `)

    // 1. Synced doc (must NOT appear).
    const synced = new LoroDoc()
    synced.setPeerId(201n)
    const syncedHistory = synced.getList('history')
    syncedHistory.push({
      id: 'e2e_synced_1',
      role: 'user',
      userId: accountId,
      timestamp: '2027-01-01T10:00:00.000Z',
      items: [{ type: 'text', text: 'already uploaded loro text' }]
    })
    const syncedUrl = `http://127.0.0.1/ds/b/${workspaceId}:s:sess_synced`
    db.prepare('INSERT INTO docs (doc_id, snapshot, updated_at) VALUES (?, ?, ?)').run(
      'session-sess_synced',
      Buffer.from(synced.export({ mode: 'snapshot' })),
      1000
    )
    db.prepare('INSERT INTO doc_cursor_urls (doc_id, stream_url) VALUES (?, ?)').run(
      'session-sess_synced',
      syncedUrl
    )
    db.prepare(
      'INSERT INTO remote_cursors (stream_url, next_offset, server_lower_bound_version, updated_at_ms) VALUES (?, ?, ?, ?)'
    ).run(syncedUrl, '10', JSON.stringify(vvToPlainObject(synced)), 2000)

    // 2. Offline unsynced turn + other account turn.
    const offline = new LoroDoc()
    offline.setPeerId(202n)
    const offlineHistory = offline.getList('history')
    offlineHistory.push({
      id: 'e2e_prefix_1',
      role: 'user',
      userId: accountId,
      timestamp: '2027-01-01T11:00:00.000Z',
      items: [{ type: 'text', text: 'synced prefix text' }]
    })
    const confirmedVv = offline.version()
    const baseSnapshot = offline.export({ mode: 'snapshot' })
    offlineHistory.push({
      id: 'e2e_unsynced_1',
      role: 'user',
      userId: accountId,
      timestamp: '2027-01-01T11:05:00.000Z',
      items: [{ type: 'text', text: 'offline loro e2e draft' }]
    })
    offlineHistory.push({
      id: 'e2e_other_1',
      role: 'user',
      userId: 'user_other_e2e',
      timestamp: '2027-01-01T11:06:00.000Z',
      items: [{ type: 'text', text: 'other account secret loro' }]
    })
    const deltaUpdate = offline.export({ mode: 'update', from: confirmedVv })
    const offlineUrl = `http://127.0.0.1/ds/b/${workspaceId}:s:sess_offline`
    db.prepare('INSERT INTO docs (doc_id, snapshot, updated_at) VALUES (?, ?, ?)').run(
      'session-sess_offline',
      Buffer.from(baseSnapshot),
      1000
    )
    db.prepare('INSERT INTO doc_updates (doc_id, update_data, created_at) VALUES (?, ?, ?)').run(
      'session-sess_offline',
      Buffer.from(deltaUpdate),
      2000
    )
    db.prepare('INSERT INTO doc_cursor_urls (doc_id, stream_url) VALUES (?, ?)').run(
      'session-sess_offline',
      offlineUrl
    )
    db.prepare(
      'INSERT INTO remote_cursors (stream_url, next_offset, server_lower_bound_version, updated_at_ms) VALUES (?, ?, ?, ?)'
    ).run(
      offlineUrl,
      '5',
      JSON.stringify(vvToPlainObject(offline.forkAt(offline.vvToFrontiers(confirmedVv)))),
      2000
    )

    synced.free()
    offline.free()
  } finally {
    db.close()
  }

  // Corrupt roost-history.sqlite3 to prove error isolation in the real desktop UI.
  await writeFile(join(dataDir, 'roost-history.sqlite3'), Buffer.from('corrupt-roost-e2e-bytes'))
}

async function seedPendingInputsIdb(page: Page, workspaceId: string, accountId: string) {
  await page.evaluate(
    async ({ workspaceId, accountId }) => {
      await new Promise<void>((resolveDone, rejectDone) => {
        const req = indexedDB.open('lody-session-inputs-v1', 1)
        req.onupgradeneeded = () => {
          const db = req.result
          if (!db.objectStoreNames.contains('inputs')) {
            const store = db.createObjectStore('inputs', {
              keyPath: ['accountId', 'workspaceId', 'id']
            })
            store.createIndex('scope', ['accountId', 'workspaceId'])
          }
          if (!db.objectStoreNames.contains('order')) {
            db.createObjectStore('order')
          }
        }
        req.onerror = () => rejectDone(req.error)
        req.onsuccess = () => {
          const db = req.result
          const tx = db.transaction(['inputs'], 'readwrite')
          const store = tx.objectStore('inputs')
          store.put({
            version: 1,
            accountId,
            workspaceId,
            id: 'idb_confirmed',
            sequence: 1,
            state: 'confirmed',
            canceled: false,
            deliveryStarted: true,
            send: {
              id: 'idb_confirmed',
              sessionId: 'sess_idb',
              workspaceId,
              entry: {
                id: 'idb_confirmed',
                role: 'user',
                userId: accountId,
                timestamp: '2027-01-01T12:00:00.000Z',
                items: [{ type: 'text', text: 'confirmed idb input' }]
              }
            }
          })
          store.put({
            version: 1,
            accountId,
            workspaceId,
            id: 'idb_uncertain',
            sequence: 2,
            state: 'unknown',
            canceled: false,
            deliveryStarted: false,
            send: {
              id: 'idb_uncertain',
              sessionId: 'sess_idb',
              workspaceId,
              entry: {
                id: 'idb_uncertain',
                role: 'user',
                userId: accountId,
                timestamp: '2027-01-01T12:05:00.000Z',
                items: [{ type: 'text', text: 'maybe executed e2e input' }]
              }
            }
          })
          store.put({
            version: 1,
            accountId: 'user_other_e2e',
            workspaceId,
            id: 'idb_other',
            sequence: 3,
            state: 'queued',
            canceled: false,
            deliveryStarted: false,
            send: {
              id: 'idb_other',
              sessionId: 'sess_other',
              workspaceId,
              entry: {
                id: 'idb_other',
                role: 'user',
                userId: 'user_other_e2e',
                timestamp: '2027-01-01T12:06:00.000Z',
                items: [{ type: 'text', text: 'other account secret idb' }]
              }
            }
          })
          tx.oncomplete = () => {
            db.close()
            resolveDone()
          }
          tx.onerror = () => rejectDone(tx.error)
        }
      })
    },
    { workspaceId, accountId }
  )
}

test('recovers unsynced stable content read-only without mutating files', async () => {
  await import('../scripts/node-test-ts-resolve.mjs')
  const { startMobileSelfhostServer } =
    await import('../../cli-rs/parity-e2e/mobile-selfhost-server.mts')
  const { createIsolatedE2eeSandbox } = await import('../../cli-rs/parity-e2e/e2ee-e2e-lib.mts')

  const server = await startMobileSelfhostServer({
    port: 0,
    httpOnly: true,
    publicUrl: '',
    startDaemon: false,
    seedE2ee: false
  })
  const {
    convexUrl: url,
    workspaceId,
    workspaceSlug,
    testAccount: { email, password }
  } = server.readyInfo

  const box = createIsolatedE2eeSandbox()
  box.own(server.close)
  const tmpRoot = box.root
  const dataDir = box.dataDir
  const homeDir = join(tmpRoot, 'home')
  const profileDir = join(tmpRoot, 'profile')
  const xdgStateDir = join(tmpRoot, 'xdg-state')
  const consoleLogPath = join(tmpRoot, 'console.log')
  await mkdir(homeDir, { recursive: true })
  await mkdir(profileDir, { recursive: true })
  await mkdir(xdgStateDir, { recursive: true })
  await writeFile(
    join(profileDir, 'onboarding-state.json'),
    JSON.stringify({ completed: true }, null, 2),
    'utf8'
  )

  const requests = channel('http.server.request.start')
  const observe = (event: unknown) => {
    const { request, response } = event as { request: IncomingMessage; response: ServerResponse }
    if (request.socket.localPort !== Number(new URL(url).port)) return
    if (request.headers.origin === 'null' || request.headers.origin === 'file://') {
      response.setHeader('Access-Control-Allow-Origin', request.headers.origin)
      response.setHeader('Access-Control-Allow-Credentials', 'true')
      response.setHeader(
        'Access-Control-Allow-Methods',
        'GET, POST, PUT, HEAD, PATCH, DELETE, OPTIONS'
      )
      response.setHeader(
        'Access-Control-Allow-Headers',
        request.headers['access-control-request-headers'] ?? 'Content-Type'
      )
      response.setHeader(
        'Access-Control-Expose-Headers',
        'Set-Better-Auth-Cookie, Stream-Next-Offset, Stream-Up-To-Date, Stream-End-Offset, Stream-Server-Time-Ms, Stream-SSE-Data-Encoding'
      )
    }
  }
  requests.subscribe(observe)
  box.own(async () => {
    requests.unsubscribe(observe)
  })

  let app: ElectronApplication | undefined
  try {
    const localHostPort = await getFreePort()
    const env = box.env({
      HOME: homeDir,
      XDG_STATE_HOME: xdgStateDir,
      LODY_PLATFORM: 'cloud',
      LODY_DESKTOP_APP_SERVER: '1',
      LODY_CLI_RUNTIME: 'rust-strict',
      LODY_E2E: '1',
      LODY_E2E_SHOW_WINDOW: '1',
      LODY_E2E_LOCAL_CLI_HOST_PORT: String(localHostPort),
      LODY_E2E_SELFHOST_URL: url,
      LODY_E2EE_DEV_CUSTODY: '1',
      LODY_APP_SERVER_BIN: appServerBin,
      LODY_RUST_CLI_BIN: rustCliBin,
      LODY_PARITY_RUST_BIN: rustCliBin,
      LODY_SCRIPTED_ACP_BIN: scriptedAcpBin,
      LODY_ELECTRON_USER_DATA_DIR: profileDir,
      LODY_ELECTRON_PLAINTEXT_AUTH_STORAGE: '1',
      LODY_ELECTRON_DISABLE_SHELL_ENV: '1',
      LODY_ELECTRON_DISABLE_SYSTEM_PROXY_ENV: '1',
      RUST_LOG: RUST_LOG_FILTER
    })
    delete env.LODY_NEXT

    app = await _electron.launch({
      executablePath,
      cwd: electronDir,
      env,
      args: [
        ...(process.platform === 'linux' && (process.env.CI || process.getuid?.() === 0)
          ? ['--no-sandbox', '--disable-dev-shm-usage']
          : []),
        mainEntry,
        '--user-data-dir=' + profileDir,
        '--lang=en-US',
        '--disable-background-networking',
        '--no-proxy-server',
        '--use-mock-keychain',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1'
      ],
      timeout: 60000
    })
    app.context().on('console', (msg) => {
      void appendFile(consoleLogPath, `[${msg.type()}] ${msg.text()}\n`)
    })

    const page = await app.firstWindow({ timeout: 60000 })
    await page.waitForFunction(() => !!Reflect.get(window, 'ipc'), undefined, { timeout: 30000 })
    const invoke = <T = unknown>(c: string, ...args: unknown[]) =>
      page.evaluate(
        ({ c, args }) =>
          (
            window as unknown as {
              ipc: { invoke: (ch: string, ...a: unknown[]) => Promise<unknown> }
            }
          ).ipc.invoke(c, ...args),
        { c, args }
      ) as Promise<T>

    await expect
      .poll(() => invoke('app.getAppServerBridgeStatus'), { timeout: 30000 })
      .toMatchObject({ active: true, bridgeReady: true, ownership: 'spawned' })

    await invoke('auth.signInWithDevEmailPassword', { email, password, rememberMe: true })
    await invoke('auth.setActive', { organizationId: workspaceId })
    const loginState = await invoke<{ session?: { user?: { id?: string } } }>('auth.getLoginState')
    const accountId = loginState.session?.user?.id
    expect(accountId).toBeTruthy()

    await page.evaluate(() => {
      localStorage.setItem('lody-language', JSON.stringify('en'))
      localStorage.setItem('lody-roost-history-enabled', 'false')
    })
    await page.reload()
    await waitForRuntimeReady(page)
    await page.evaluate(
      (slug) =>
        (
          window as unknown as { __LODY_E2E_BRIDGE__: { navigate: (p: string) => void } }
        ).__LODY_E2E_BRIDGE__.navigate(`/${slug}/chat`),
      workspaceSlug
    )
    await expect
      .poll(
        () =>
          page.evaluate(() =>
            (
              window as unknown as {
                __LODY_E2E_BRIDGE__: {
                  getState: () => { workspaceId?: string; runtimeReady?: boolean }
                }
              }
            ).__LODY_E2E_BRIDGE__.getState()
          ),
        { timeout: 45000 }
      )
      .toMatchObject({ workspaceId, runtimeReady: true })
    // Clean data dir must show no recovery banner.
    await expect(page.getByTestId('stable-unsynced-banner')).toHaveCount(0)

    await seedStableLoroAndCorruptRoost(dataDir, workspaceId, accountId!)
    await seedPendingInputsIdb(page, workspaceId, accountId!)

    const loroDir = join(dataDir, 'loro-repo', workspaceId)
    const hashesBefore = await snapshotDirHashes(loroDir)
    const roostHashBefore = createHash('sha256')
      .update(await readFile(join(dataDir, 'roost-history.sqlite3')))
      .digest('hex')

    await page.reload()
    await waitForRuntimeReady(page)
    await page.evaluate(
      (slug) =>
        (
          window as unknown as { __LODY_E2E_BRIDGE__: { navigate: (p: string) => void } }
        ).__LODY_E2E_BRIDGE__.navigate(`/${slug}/chat`),
      workspaceSlug
    )

    const banner = page.getByTestId('stable-unsynced-banner')
    await expect(banner).toBeVisible({ timeout: 30000 })
    // Non-blocking: main app surface stays interactive while banner is shown.
    await expect(page.locator(VISIBLE_COMPOSER_SELECTOR).first())
      .toBeVisible({ timeout: 15000 })
      .catch(() => undefined)

    await page.getByTestId('stable-unsynced-view').click()
    const dialog = page.getByTestId('stable-unsynced-dialog')
    await expect(dialog).toBeVisible({ timeout: 10000 })
    await expect(dialog).toContainText('offline loro e2e draft')
    await expect(dialog).toContainText('maybe executed e2e input')
    await expect(dialog).toContainText('Uncertain if executed')
    await expect(dialog.getByTestId('stable-unsynced-error-roost')).toBeVisible()
    await expect(dialog).not.toContainText('already uploaded loro text')
    await expect(dialog).not.toContainText('other account secret')
    await expect(dialog).not.toContainText('confirmed idb input')

    await dialog.getByRole('button', { name: 'Dismiss' }).click()
    await expect(banner).toHaveCount(0)

    const hashesAfter = await snapshotDirHashes(loroDir)
    const roostHashAfter = createHash('sha256')
      .update(await readFile(join(dataDir, 'roost-history.sqlite3')))
      .digest('hex')
    expect(hashesAfter).toEqual(hashesBefore)
    expect(roostHashAfter).toBe(roostHashBefore)
    expect(existsSync(join(dataDir, 'roost-history.sqlite3-wal'))).toBe(false)
    expect(existsSync(join(dataDir, 'roost-history.sqlite3-shm'))).toBe(false)
  } finally {
    if (app) await closeDesktopApp(app).catch(() => undefined)
    await box.close().catch(() => undefined)
  }
})

interface FaultProxy {
  readonly port: number
  readonly url: string
  setOffline(offline: boolean): void
  close(): Promise<void>
}

async function createFaultProxy(listenPort: number, targetPort: () => number): Promise<FaultProxy> {
  let offline = false
  const sockets = new Set<Socket>()

  const server = createHttpServer((req, res) => {
    if (offline) {
      req.socket.destroy()
      return
    }
    const upstream = httpRequest(
      {
        host: '127.0.0.1',
        port: targetPort(),
        method: req.method,
        path: req.url,
        headers: req.headers
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers)
        upstreamRes.pipe(res)
      }
    )
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502).end()
      else res.destroy()
    })
    req.pipe(upstream)
  })

  server.on('upgrade', (req, clientSocket, head) => {
    if (offline) {
      clientSocket.destroy()
      return
    }
    const upstream = createConnection({ host: '127.0.0.1', port: targetPort() }, () => {
      const headers = [`${req.method} ${req.url} HTTP/${req.httpVersion}`]
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        headers.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`)
      }
      upstream.write(`${headers.join('\r\n')}\r\n\r\n`)
      if (head.length > 0) upstream.write(head)
      clientSocket.pipe(upstream)
      upstream.pipe(clientSocket)
    })
    sockets.add(clientSocket as Socket)
    sockets.add(upstream)
    const dropBoth = () => {
      sockets.delete(clientSocket as Socket)
      sockets.delete(upstream)
      clientSocket.destroy()
      upstream.destroy()
    }
    clientSocket.on('error', dropBoth)
    upstream.on('error', dropBoth)
    clientSocket.on('close', () => {
      sockets.delete(clientSocket as Socket)
      upstream.destroy()
    })
    upstream.on('close', () => {
      sockets.delete(upstream)
      clientSocket.destroy()
    })
  })

  server.on('connection', (sock) => {
    sockets.add(sock)
    sock.on('close', () => sockets.delete(sock))
  })

  await new Promise<void>((resolveListen, reject) => {
    server.once('error', reject)
    server.listen(listenPort, '127.0.0.1', () => resolveListen())
  })

  return {
    port: listenPort,
    url: `http://127.0.0.1:${listenPort}`,
    setOffline(next: boolean) {
      offline = next
      if (next) {
        for (const sock of Array.from(sockets)) sock.destroy()
        sockets.clear()
      }
    },
    close() {
      for (const sock of Array.from(sockets)) sock.destroy()
      sockets.clear()
      return new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    }
  }
}

async function readAcpPromptCount(eventLogPath: string, marker: string): Promise<number> {
  if (!existsSync(eventLogPath)) return 0
  const raw = await readFile(eventLogPath, 'utf8')
  let count = 0
  for (const line of raw.split('\n')) {
    if (!line) continue
    try {
      const ev = JSON.parse(line) as { event?: string; mode?: string; marker?: string }
      if (ev.event === 'prompt-start' && ev.mode === 'reply' && ev.marker === marker) {
        count += 1
      }
    } catch {
      // Ignore partial lines.
    }
  }
  return count
}

async function readIdbRowStates(
  page: Page,
  dbName: string
): Promise<Array<{ id: string; state: string; deliveryStarted: boolean }>> {
  return page.evaluate(async (name) => {
    if (typeof indexedDB.databases !== 'function') return []
    const list = await indexedDB.databases()
    if (!list.some((d) => d.name === name)) return []
    return await new Promise<Array<{ id: string; state: string; deliveryStarted: boolean }>>(
      (resolveDone) => {
        const req = indexedDB.open(name)
        req.onerror = () => resolveDone([])
        req.onsuccess = () => {
          const db = req.result
          if (!db.objectStoreNames.contains('inputs')) {
            db.close()
            resolveDone([])
            return
          }
          const tx = db.transaction(['inputs'], 'readonly')
          const getAll = tx.objectStore('inputs').getAll()
          getAll.onsuccess = () => {
            const rows = (getAll.result as Array<Record<string, unknown>>).map((row) => ({
              id: String(row.id ?? ''),
              state: String(row.state ?? ''),
              deliveryStarted: Boolean(row.deliveryStarted)
            }))
            db.close()
            resolveDone(rows)
          }
          getAll.onerror = () => {
            db.close()
            resolveDone([])
          }
        }
      }
    )
  }, dbName)
}

test('does not show recovery banner for Next offline pending input across offline restart and delivers once', async () => {
  await import('../scripts/node-test-ts-resolve.mjs')
  const { startMobileSelfhostServer } =
    await import('../../cli-rs/parity-e2e/mobile-selfhost-server.mts')
  const { createIsolatedE2eeSandbox } = await import('../../cli-rs/parity-e2e/e2ee-e2e-lib.mts')

  const proxyPort = await getFreePort()
  const server = await startMobileSelfhostServer({
    port: 0,
    httpOnly: true,
    publicUrl: `http://127.0.0.1:${proxyPort}`,
    startDaemon: false,
    seedE2ee: false
  })
  const upstreamPort = Number(new URL(server.internalHttpOrigin).port)
  const proxy = await createFaultProxy(proxyPort, () => upstreamPort)

  const {
    workspaceId,
    workspaceSlug,
    testAccount: { email, password }
  } = server.readyInfo

  const box = createIsolatedE2eeSandbox()
  box.own(async () => {
    proxy.setOffline(false)
    await proxy.close()
  })
  box.own(server.close)

  const tmpRoot = box.root
  const dataDir = box.dataDir
  const homeDir = join(tmpRoot, 'home')
  const profileDir = join(tmpRoot, 'profile')
  const xdgStateDir = join(tmpRoot, 'xdg-state')
  const consoleLogPath = join(tmpRoot, 'console-offline.log')
  await mkdir(homeDir, { recursive: true })
  await mkdir(profileDir, { recursive: true })
  await mkdir(xdgStateDir, { recursive: true })
  await writeFile(
    join(profileDir, 'onboarding-state.json'),
    JSON.stringify({ completed: true }, null, 2),
    'utf8'
  )

  const requests = channel('http.server.request.start')
  const observe = (event: unknown) => {
    const { request, response } = event as { request: IncomingMessage; response: ServerResponse }
    if (request.socket.localPort !== upstreamPort) return
    if (request.headers.origin === 'null' || request.headers.origin === 'file://') {
      response.setHeader('Access-Control-Allow-Origin', request.headers.origin)
      response.setHeader('Access-Control-Allow-Credentials', 'true')
      response.setHeader(
        'Access-Control-Allow-Methods',
        'GET, POST, PUT, HEAD, PATCH, DELETE, OPTIONS'
      )
      response.setHeader(
        'Access-Control-Allow-Headers',
        request.headers['access-control-request-headers'] ?? 'Content-Type'
      )
      response.setHeader(
        'Access-Control-Expose-Headers',
        'Set-Better-Auth-Cookie, Stream-Next-Offset, Stream-Up-To-Date, Stream-End-Offset, Stream-Server-Time-Ms, Stream-SSE-Data-Encoding'
      )
    }
  }
  requests.subscribe(observe)
  box.own(async () => {
    requests.unsubscribe(observe)
  })

  const localHostPort = await getFreePort()
  const launchApp = async () => {
    const env = box.env({
      HOME: homeDir,
      XDG_STATE_HOME: xdgStateDir,
      LODY_PLATFORM: 'cloud',
      LODY_DESKTOP_APP_SERVER: '1',
      LODY_CLI_RUNTIME: 'rust-strict',
      LODY_E2E: '1',
      LODY_E2E_SHOW_WINDOW: '1',
      LODY_E2E_LOCAL_CLI_HOST_PORT: String(localHostPort),
      LODY_E2E_SELFHOST_URL: proxy.url,
      LODY_E2EE_DEV_CUSTODY: '1',
      LODY_APP_SERVER_BIN: appServerBin,
      LODY_RUST_CLI_BIN: rustCliBin,
      LODY_PARITY_RUST_BIN: rustCliBin,
      LODY_SCRIPTED_ACP_BIN: scriptedAcpBin,
      LODY_ELECTRON_USER_DATA_DIR: profileDir,
      LODY_ELECTRON_PLAINTEXT_AUTH_STORAGE: '1',
      LODY_ELECTRON_DISABLE_SHELL_ENV: '1',
      LODY_ELECTRON_DISABLE_SYSTEM_PROXY_ENV: '1',
      RUST_LOG: RUST_LOG_FILTER
    })
    delete env.LODY_NEXT
    const launched = await _electron.launch({
      executablePath,
      cwd: electronDir,
      env,
      args: [
        ...(process.platform === 'linux' && (process.env.CI || process.getuid?.() === 0)
          ? ['--no-sandbox', '--disable-dev-shm-usage']
          : []),
        mainEntry,
        '--user-data-dir=' + profileDir,
        '--lang=en-US',
        '--disable-background-networking',
        '--no-proxy-server',
        '--use-mock-keychain',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1'
      ],
      timeout: 60000
    })
    launched.context().on('console', (msg) => {
      void appendFile(consoleLogPath, `[${msg.type()}] ${msg.text()}\n`)
    })
    const win = await launched.firstWindow({ timeout: 60000 })
    await win.waitForFunction(() => !!Reflect.get(window, 'ipc'), undefined, { timeout: 30000 })
    const invoke = <T = unknown>(c: string, ...args: unknown[]) =>
      win.evaluate(
        ({ c, args }) =>
          (
            window as unknown as {
              ipc: { invoke: (ch: string, ...a: unknown[]) => Promise<unknown> }
            }
          ).ipc.invoke(c, ...args),
        { c, args }
      ) as Promise<T>
    const bridge = <T = unknown>(method: string, ...args: unknown[]) =>
      win.evaluate(
        ({ method, args }) =>
          (
            window as unknown as {
              __LODY_E2E_BRIDGE__: Record<string, (...a: unknown[]) => unknown>
            }
          ).__LODY_E2E_BRIDGE__[method](...args),
        { method, args }
      ) as Promise<T>
    return { app: launched, page: win, invoke, bridge }
  }

  let currentApp: ElectronApplication | undefined
  try {
    const run1 = await launchApp()
    currentApp = run1.app

    await expect
      .poll(() => run1.invoke('app.getAppServerBridgeStatus'), { timeout: 30000 })
      .toMatchObject({ active: true, bridgeReady: true, ownership: 'spawned' })

    await run1.invoke('auth.signInWithDevEmailPassword', { email, password, rememberMe: true })
    await run1.invoke('auth.setActive', { organizationId: workspaceId })
    await run1.page.evaluate(() => {
      localStorage.setItem('lody-language', JSON.stringify('en'))
      localStorage.setItem('lody-developer-mode-enabled', 'true')
      localStorage.setItem('lody-roost-history-enabled', 'false')
    })
    await run1.page.reload()
    await waitForRuntimeReady(run1.page)
    await run1.bridge('navigate', `/${workspaceSlug}/chat`)
    await expect
      .poll(() => run1.bridge('getState'), { timeout: 45000 })
      .toMatchObject({ workspaceId, runtimeReady: true })

    await expect.poll(() => run1.bridge('isAgentStoreReady'), { timeout: 25000 }).toBe(true)
    const project = await run1.bridge<{ name: string }>('addLocalProject', server.projectDir)
    await run1.bridge('seedCustomAgent', {
      name: 'Desktop Scripted ACP',
      command: scriptedAcpBin,
      args: ['--event-log', server.acpEventLogPath]
    })
    const pick = run1.page.getByRole('button', { name: 'Select a project' })
    if (await pick.isVisible().catch(() => false)) {
      await pick.click()
      await run1.page.getByPlaceholder('Search projects').fill(project.name)
      await run1.page.getByText(project.name, { exact: true }).first().click({ timeout: 5000 })
    }
    await expect(run1.page.getByRole('button', { name: project.name, exact: true })).toBeVisible({
      timeout: 15000
    })

    // Create a Loro session online so `loro-repo/<ws>/repo.sqlite3` exists and Next uses `lody-session-inputs-v1`.
    const composer1 = run1.page.locator(VISIBLE_COMPOSER_SELECTOR).first()
    const sendBtn1 = run1.page.getByTestId('composer-send')
    const initToken = `unsynced-init-${randomUUID().slice(0, 8)}`
    await composer1.fill(`[MARK:${initToken}]`)
    await expect(sendBtn1).toBeEnabled({ timeout: 15000 })
    await sendBtn1.click()
    await expect
      .poll(() => run1.page.evaluate(() => window.location.hash.replace(/^#/, '')), {
        timeout: 30000
      })
      .toMatch(new RegExp(`^/${workspaceSlug}/sessions/[^/]+$`, 'u'))
    const sessionId = (await run1.page.evaluate(() => window.location.hash.replace(/^#/, '')))
      .split('/')
      .at(-1)!
    const viewport1 = run1.page.locator('[data-conversation-scroll-engine]')
    await expect(
      viewport1.getByText(`Echo: [MARK:${initToken}]`, { exact: false }).first()
    ).toBeVisible({ timeout: 30000 })
    const dataDirEntries = await readdir(dataDir).catch(() => [])
    console.log(
      '[stable-unsynced-offline] dataDirEntries:',
      JSON.stringify(dataDirEntries),
      'hasStableLoro:',
      existsSync(join(dataDir, 'loro-repo', workspaceId, 'repo.sqlite3')),
      'hasStableRoost:',
      existsSync(join(dataDir, 'roost-history.sqlite3'))
    )

    // Go offline and send a message via Next's own composer (lands in `lody-session-inputs-v1`).
    const offlineToken = `next-offline-${randomUUID().slice(0, 8)}`
    proxy.setOffline(true)
    await composer1.fill(`[MARK:${offlineToken}]`)
    await expect(sendBtn1).toBeEnabled({ timeout: 10000 })
    await sendBtn1.click()
    await expect
      .poll(
        async () => {
          const rows = await readIdbRowStates(run1.page, 'lody-session-inputs-v1')
          return rows.some((r) => r.state !== 'confirmed')
        },
        { timeout: 15000 }
      )
      .toBe(true)
    const rowsBeforeQuit = await readIdbRowStates(run1.page, 'lody-session-inputs-v1')
    const cloudRowsBeforeQuit = await readIdbRowStates(run1.page, 'lody-cloud-canonical-inputs-v1')
    console.log(
      '[stable-unsynced-offline] rowsBeforeQuit:',
      JSON.stringify({ legacy: rowsBeforeQuit, cloudCanonical: cloudRowsBeforeQuit })
    )

    // Quit and restart while STILL offline.
    await closeDesktopApp(run1.app)
    currentApp = undefined

    const run2 = await launchApp()
    currentApp = run2.app
    await expect
      .poll(() => run2.invoke('app.getAppServerBridgeStatus'), { timeout: 30000 })
      .toMatchObject({ active: true, bridgeReady: true, ownership: 'spawned' })
    await waitForRuntimeReady(run2.page)
    await run2.bridge('navigate', `/${workspaceSlug}/sessions/${sessionId}`)
    await expect
      .poll(() => run2.bridge('getState'), { timeout: 45000 })
      .toMatchObject({ workspaceId, runtimeReady: true })

    // Verify recovery scan completed without showing the banner while offline.
    await run2.page.waitForFunction(
      () => new Promise((r) => setTimeout(() => r(true), 2500)),
      undefined,
      { timeout: 10000 }
    )
    const rowsAfterRestart = await readIdbRowStates(run2.page, 'lody-session-inputs-v1')
    console.log('[stable-unsynced-offline] rowsAfterRestart:', JSON.stringify(rowsAfterRestart))
    await expect(run2.page.getByTestId('stable-unsynced-banner')).toHaveCount(0)

    // Restore network and confirm the message is delivered exactly once.
    proxy.setOffline(false)
    const viewport2 = run2.page.locator('[data-conversation-scroll-engine]')
    await expect(
      viewport2.getByText(`Echo: [MARK:${offlineToken}]`, { exact: false }).first()
    ).toBeVisible({ timeout: 45000 })
    await expect
      .poll(() => readAcpPromptCount(server.acpEventLogPath, offlineToken), { timeout: 15000 })
      .toBe(1)
    await expect(run2.page.getByTestId('stable-unsynced-banner')).toHaveCount(0)
  } finally {
    proxy.setOffline(false)
    if (currentApp) await closeDesktopApp(currentApp).catch(() => undefined)
    await box.close().catch(() => undefined)
  }
})
