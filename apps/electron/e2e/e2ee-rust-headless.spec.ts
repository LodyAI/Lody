import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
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
import type { ElectronCliState } from '../../../packages/shared/src/electron-ipc.ts'
import type { readDaemonInfo, TestAccount } from '../../cli-rs/parity-e2e/e2ee-e2e-lib.mts'

type DaemonRunInfo = Awaited<ReturnType<typeof readDaemonInfo>>
const loadHarness = () => import('../../cli-rs/parity-e2e/e2ee-e2e-lib.mts')

function startShell2Helper() {
  const helperEnv = { ...process.env }
  delete helperEnv.NODE_OPTIONS
  const child = spawn(
    process.execPath,
    [
      '--no-use-env-proxy',
      '--import',
      resolve(__dirname, '../scripts/node-test-ts-resolve.mjs'),
      resolve(__dirname, './e2ee-shell2-helper.mts'),
      '--stdio'
    ],
    { env: helperEnv, stdio: ['pipe', 'pipe', 'pipe'] }
  )
  let nextId = 1
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>()
  let stderrBuf = ''
  child.stderr.on('data', (chunk) => {
    stderrBuf += chunk.toString('utf8')
  })
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity })
  rl.on('line', (line) => {
    if (!line.trim()) return
    const msg = JSON.parse(line) as { id: number; ok: boolean; result?: any; error?: string }
    const entry = pending.get(msg.id)
    if (!entry) return
    pending.delete(msg.id)
    if (msg.ok) entry.resolve(msg.result)
    else entry.reject(new Error(msg.error ?? 'shell2 helper error'))
  })
  child.on('exit', (code) => {
    for (const entry of pending.values()) {
      entry.reject(new Error(`shell2 helper exited (${code}): ${stderrBuf}`))
    }
    pending.clear()
  })
  const call = <T>(op: string, params: Record<string, unknown>): Promise<T> =>
    new Promise((resolveCall, rejectCall) => {
      const id = nextId++
      pending.set(id, { resolve: resolveCall, reject: rejectCall })
      child.stdin.write(`${JSON.stringify({ id, op, params })}\n`)
    })
  return {
    createOwnerFixture: async (
      cloudUrl: string,
      account: TestAccount,
      workspaceId: string,
      custodyDir: string
    ) => {
      const { fixtureId } = await call<{ fixtureId: string }>('createOwnerFixture', {
        cloudUrl,
        account,
        workspaceId,
        custodyDir
      })
      return fixtureId
    },
    pairElectronDaemon: (
      run: DaemonRunInfo,
      fixtureId: string,
      cloudUrl: string,
      machineId: string
    ) =>
      call<string>('pairElectronDaemon', {
        fixtureId,
        socketPath: run.controlSocketPath,
        token: run.token,
        cloudUrl,
        machineId
      }),
    buildSignedRevocationRecordHex: (fixtureId: string, targetDeviceIdHex: string) =>
      call<string>('buildSignedRevocationRecordHex', { fixtureId, targetDeviceIdHex }),
    buildSignedUpgradeRecordHex: (fixtureId: string, requiredVersion: number) =>
      call<string>('buildSignedUpgradeRecordHex', { fixtureId, requiredVersion }),
    close: async () => {
      rl.close()
      child.kill('SIGTERM')
    }
  }
}

const electronDir = resolve(__dirname, '..')
const electron = createRequire(join(electronDir, 'package.json'))('electron') as string

type CliBridge = { invoke(channel: 'cli.getState'): Promise<ElectronCliState> }
const getCliState = (page: Page) =>
  page.evaluate(() => {
    if (!('ipc' in window)) throw new Error('Electron preload has not initialized')
    return (window.ipc as CliBridge).invoke('cli.getState')
  })

async function withDesktop(
  only: string,
  run: (context: {
    app: ElectronApplication
    page: Page
    dataDir: string
    observedPids: Set<number>
    account: TestAccount
    cloudUrl: string
    rustBin: string
    pageErrors: string[]
    reactErrors: string[]
  }) => Promise<void>,
  setup?: (input: {
    sandbox: Awaited<
      ReturnType<Awaited<ReturnType<typeof loadHarness>>['createIsolatedE2eeSandbox']>
    >
    account: TestAccount
    cloudUrl: string
    rustBin: string
  }) => Promise<{ extraEnv?: Record<string, string>; seedAccount?: boolean } | void>
) {
  const {
    allocateE2eeHostEndpoint,
    assertLoopback,
    assertProcessGone,
    createIsolatedE2eeSandbox,
    E2eeArtifactBundle,
    readDaemonInfo,
    repoRoot,
    runCommand,
    seedCliAccount
  } = await loadHarness()
  const sandbox = createIsolatedE2eeSandbox()
  const bundle = new E2eeArtifactBundle(
    sandbox.artifactDir,
    only,
    process.env.LODY_E2EE_SEED ?? 'local'
  )
  await bundle.onFailure(async () => {
    let app: ElectronApplication | undefined
    let page: Page | undefined
    const observedPids = new Set<number>()
    try {
      const account = JSON.parse(process.env.LODY_E2EE_TEST_ACCOUNT ?? 'null') as TestAccount | null
      const binaryPath = process.env.LODY_RUST_CLI_BIN
      const cloudUrl = process.env.LODY_E2E_SELFHOST_URL ?? process.env.VITE_CONVEX_DEPLOY_URL
      if (!account || !binaryPath || !cloudUrl) {
        throw new Error('Run this suite with pnpm e2e:e2ee-rust-headless')
      }
      assertLoopback(cloudUrl)
      const setupResult = await setup?.({ sandbox, account, cloudUrl, rustBin: binaryPath })
      if (setupResult?.seedAccount !== false) {
        seedCliAccount(sandbox.dataDir, { ...account, machineId: randomUUID() })
      }
      const profile = join(sandbox.root, 'electron-user-data')
      app = await _electron.launch({
        cwd: electronDir,
        executablePath: electron,
        env: sandbox.env({
          ...(await allocateE2eeHostEndpoint()),
          LODY_E2E_SELFHOST_URL: cloudUrl,
          LODY_E2E_SELFHOST_SITE_URL: process.env.LODY_E2E_SELFHOST_SITE_URL,
          LODY_E2E_SELFHOST_WORKER_URL: process.env.LODY_E2E_SELFHOST_WORKER_URL,
          LODY_E2E_CA_CERT: process.env.LODY_E2E_CA_CERT,
          LODY_CLI_RUNTIME: 'rust',
          LODY_RUST_CLI_BIN: binaryPath,
          LODY_E2EE_DEV_CUSTODY: '1',
          LODY_ELECTRON_USER_DATA_DIR: profile,
          LODY_ELECTRON_PLAINTEXT_AUTH_STORAGE: '1',
          LODY_ELECTRON_DISABLE_SHELL_ENV: '1',
          LODY_ELECTRON_DISABLE_SYSTEM_PROXY_ENV: '1',
          ...(setupResult?.extraEnv ?? {})
        }),
        args: [
          join(electronDir, 'out/main/index.js'),
          `--user-data-dir=${profile}`,
          '--lang=en-US',
          '--disable-background-networking',
          '--no-proxy-server',
          ...(process.platform === 'darwin' ? ['--use-mock-keychain'] : []),
          '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1',
          ...(process.platform === 'linux' && process.env.CI ? ['--no-sandbox'] : [])
        ],
        timeout: 30_000
      })
      bundle.record('electron-launched', { pid: app.process().pid })
      const pageErrors: string[] = []
      const reactErrors: string[] = []
      page = await app.firstWindow()
      page.on('pageerror', (err) => pageErrors.push(err.message))
      page.on('console', (msg) => {
        if (msg.type() === 'error' && msg.text().includes('Minified React error')) {
          reactErrors.push(msg.text())
        }
      })
      await run({
        app,
        page,
        dataDir: sandbox.dataDir,
        observedPids,
        account,
        cloudUrl,
        rustBin: binaryPath,
        pageErrors,
        reactErrors
      })
    } catch (error) {
      if (page) {
        bundle.record('cli-state', await getCliState(page).catch(() => null))
      }
      if (process.env.LODY_RUST_CLI_BIN && app) {
        const snapshot = await runCommand(
          process.env.LODY_RUST_CLI_BIN,
          ['doctor', '--daemon', '--json'],
          sandbox.env(),
          repoRoot,
          AbortSignal.timeout(3000)
        ).then(
          (stdout) => JSON.parse(stdout),
          (failure: unknown) => ({ error: String(failure) })
        )
        bundle.doctorSnapshot('rust', snapshot)
      }
      throw error
    } finally {
      const last = await readDaemonInfo(sandbox.dataDir).catch(() => undefined)
      if (last) observedPids.add(last.pid)
      try {
        const electronPid = app?.process()?.pid
        if (app) {
          const { closeDesktopApp } = await import('./e2ee-selfhost-fixture.mts')
          await closeDesktopApp(app)
        }
        if (electronPid) {
          await expect
            .poll(() => {
              try {
                assertProcessGone(electronPid)
                return 'exited'
              } catch {
                return 'alive'
              }
            })
            .toBe('exited')
        }
        for (const pid of observedPids) {
          await expect
            .poll(() => {
              try {
                assertProcessGone(pid)
                return 'exited'
              } catch {
                return 'alive'
              }
            })
            .toBe('exited')
        }
      } finally {
        await sandbox.close()
      }
    }
  })
}

async function udsPost(run: DaemonRunInfo, path: string, body: unknown) {
  return new Promise<{ status: number; data: any; raw: string }>((resolveReq, reject) => {
    const payload = JSON.stringify(body)
    const req = httpRequest(
      {
        socketPath: run.controlSocketPath,
        path,
        method: 'POST',
        headers: {
          authorization: `Bearer ${run.token}`,
          'x-lody-local-control': '1',
          'x-lody-local-token': run.token,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload)
        }
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)))
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8')
          let data: unknown = raw
          try {
            data = JSON.parse(raw)
          } catch {}
          resolveReq({ status: res.statusCode ?? 0, data, raw })
        })
      }
    )
    req.on('error', reject)
    req.end(payload)
  })
}

async function assertZeroWireViolations(cloudUrl: string) {
  const violationsResp = await fetch(`${cloudUrl}/__audit/violations`)
  expect(violationsResp.ok).toBe(true)
  expect(await violationsResp.json()).toEqual([])
}

async function assertRendererHealthy(
  page: Page,
  pageErrors: readonly string[],
  reactErrors: readonly string[]
) {
  expect(pageErrors).toEqual([])
  expect(reactErrors).toEqual([])
  await expect
    .poll(
      async () => {
        const info = await page.evaluate(() => ({
          rootHtmlLen: document.getElementById('root')?.innerHTML.length ?? 0,
          bodyTextLen: (document.body?.innerText ?? '').trim().length
        }))
        return info.rootHtmlLen > 0 && info.bodyTextLen > 0
      },
      { timeout: 10_000 }
    )
    .toBe(true)
  const bodyText = await page.evaluate(() => document.body?.innerText ?? '')
  expect(bodyText).not.toMatch(
    /Minified React error|ledger-feed|wrong-parent|RangeError|Cannot read properties of undefined/i
  )
}

async function hasFileNamed(dir: string, target: string): Promise<boolean> {
  for (const ent of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const p = join(dir, ent.name)
    if (ent.isDirectory()) {
      if (await hasFileNamed(p, target)) return true
    } else if (ent.name === target) return true
  }
  return false
}

test('Shell-1 real preload IPC reports a Rust daemon owned by Electron, and quit reaps it', async () => {
  await withDesktop(
    'Shell-1',
    async ({ app, page, dataDir, observedPids, cloudUrl, rustBin, pageErrors, reactErrors }) => {
      const { readDaemonInfo, readDaemonHealth, runCommand, repoRoot } = await loadHarness()
      await expect
        .poll(() => getCliState(page))
        .toMatchObject({
          phase: 'running',
          runtimeOwnership: 'owned',
          runtime: { supervisor: { pid: app.process().pid, launchMode: 'electron' } }
        })
      const state = await getCliState(page)
      const run = await readDaemonInfo(dataDir)
      expect(run.pid).toBe(state.runtime?.pid)
      observedPids.add(run.pid)
      expect(await readDaemonHealth(run)).toBe(200)
      const endpoints = await page.evaluate(() => Reflect.get(window, '__LODY_CLOUD_ENDPOINTS__'))
      expect(endpoints).toMatchObject({
        VITE_CONVEX_DEPLOY_URL: cloudUrl,
        VITE_CONVEX_SITE_URL: process.env.LODY_E2E_SELFHOST_SITE_URL ?? cloudUrl,
        VITE_SERVER_URL: process.env.LODY_E2E_SELFHOST_WORKER_URL ?? cloudUrl,
        VITE_LORO_STREAMS_BASE_URL: process.env.LODY_E2E_SELFHOST_WORKER_URL ?? cloudUrl
      })
      expect(
        await app.evaluate(async ({ net }) => {
          const { VITE_CONVEX_DEPLOY_URL } = Reflect.get(globalThis, '__LODY_CLOUD_ENDPOINTS__')
          return (await net.fetch(VITE_CONVEX_DEPLOY_URL + '/healthz')).json()
        })
      ).toEqual({ ok: true })
      expect(
        await app
          .browserWindow(page)
          .then(
            async (window) => await window.evaluate((browserWindow) => browserWindow.isVisible())
          )
      ).toBe(false)

      const doctorOut = await runCommand(
        rustBin,
        ['doctor', '--daemon', '--json'],
        { ...process.env, LODY_DATA_DIR: dataDir },
        repoRoot,
        AbortSignal.timeout(5000)
      )
      const doctor = JSON.parse(doctorOut)
      expect(doctor?.e2ee?.enabled).toBe(true)
      await assertRendererHealthy(page, pageErrors, reactErrors)
      await assertZeroWireViolations(cloudUrl)
    }
  )
})

test('Shell-2 recovery states handle incompatible local data, machine revocation and upgrade required cleanly', async () => {
  const workspaceId = process.env.LODY_E2EE_TEST_WORKSPACE_ID
  if (!workspaceId) throw new Error('LODY_E2EE_TEST_WORKSPACE_ID is required for Shell-2')
  const helper = startShell2Helper()
  try {
    const partAMachineId = `shell2-a-${randomUUID()}`
    let partAFixtureId = ''
    await withDesktop(
      'Shell-2-partA',
      async ({
        app,
        page,
        dataDir,
        observedPids,
        account,
        cloudUrl,
        rustBin,
        pageErrors,
        reactErrors
      }) => {
        const { readDaemonInfo, runCommand, repoRoot } = await loadHarness()
        await expect
          .poll(() => getCliState(page), { timeout: 15_000 })
          .toMatchObject({
            phase: 'running',
            runtimeOwnership: 'owned',
            runtime: { supervisor: { pid: app.process().pid, launchMode: 'electron' } }
          })
        const run = await readDaemonInfo(dataDir)
        observedPids.add(run.pid)

        await expect
          .poll(
            async () => {
              const st = await getCliState(page)
              return (st.runtime as any)?.e2ee?.workspaces?.find(
                (w: any) => w.workspaceId === workspaceId
              )
            },
            { timeout: 15_000 }
          )
          .toMatchObject({
            state: 'local_data_incompatible',
            isFailClosed: true
          })

        const incompatDoctor = JSON.parse(
          await runCommand(
            rustBin,
            ['doctor', '--daemon', '--json'],
            { ...process.env, LODY_DATA_DIR: dataDir },
            repoRoot,
            AbortSignal.timeout(5000)
          )
        )
        const incompatWs = incompatDoctor?.e2ee?.workspaces?.find(
          (w: any) => w.workspaceId === workspaceId
        )
        expect(incompatWs?.state).toBe('local_data_incompatible')
        await assertRendererHealthy(page, pageErrors, reactErrors)

        const resetRes = await udsPost(run, '/e2ee/reset-identity', {
          accountId: account.userId,
          workspaceId,
          machineId: partAMachineId,
          resetId: randomUUID()
        })
        expect(resetRes.status).toBe(200)
        expect(resetRes.data?.ok).toBe(true)

        const pairedDeviceId = await helper.pairElectronDaemon(
          run,
          partAFixtureId,
          cloudUrl,
          partAMachineId
        )
        await expect
          .poll(
            async () => {
              const st = await getCliState(page)
              return (st.runtime as any)?.e2ee?.workspaces?.find(
                (w: any) => w.workspaceId === workspaceId
              )
            },
            { timeout: 15_000 }
          )
          .toMatchObject({ state: 'unlocked' })

        const revokeHex = await helper.buildSignedRevocationRecordHex(
          partAFixtureId,
          pairedDeviceId
        )
        const revokeResp = await fetch(`${cloudUrl}/__control/revoke-record`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            workspaceId,
            deviceId: pairedDeviceId,
            recordHex: revokeHex
          })
        })
        expect(revokeResp.ok).toBe(true)

        await expect
          .poll(
            async () => {
              const st = await getCliState(page)
              const ws = (st.runtime as any)?.e2ee?.workspaces?.find(
                (w: any) => w.workspaceId === workspaceId
              )
              return !ws || ws.state === 'removed' ? 'removed' : ws.state
            },
            { timeout: 15_000 }
          )
          .toBe('removed')
        expect(await hasFileNamed(dataDir, 'removed.json')).toBe(true)
        await assertRendererHealthy(page, pageErrors, reactErrors)
        await assertZeroWireViolations(cloudUrl)
      },
      async ({ sandbox, account, cloudUrl }) => {
        const { seedCliAccount } = await loadHarness()
        const resetCloud = await fetch(`${cloudUrl}/__control/reset-workspace`, { method: 'POST' })
        expect(resetCloud.ok).toBe(true)
        partAFixtureId = await helper.createOwnerFixture(
          cloudUrl,
          account,
          workspaceId,
          join(sandbox.root, 'custody-a')
        )
        const acctHash = createHash('sha256').update(account.userId).digest('hex').slice(0, 16)
        const legacyCustody = join(sandbox.dataDir, 'e2ee', acctHash, workspaceId, 'custody')
        await mkdir(legacyCustody, { recursive: true })
        await writeFile(join(legacyCustody, 'legacy.machine.device'), 'ts-legacy-v1-blob')
        seedCliAccount(sandbox.dataDir, { ...account, machineId: partAMachineId })
        return { seedAccount: false }
      }
    )

    const partBMachineId = `shell2-b-${randomUUID()}`
    let partBFixtureId = ''
    await withDesktop(
      'Shell-2-partB',
      async ({ app, page, dataDir, observedPids, cloudUrl, rustBin, pageErrors, reactErrors }) => {
        const { readDaemonInfo, runCommand, repoRoot } = await loadHarness()
        await expect
          .poll(() => getCliState(page), { timeout: 15_000 })
          .toMatchObject({
            phase: 'running',
            runtimeOwnership: 'owned',
            runtime: { supervisor: { pid: app.process().pid, launchMode: 'electron' } }
          })
        const run1 = await readDaemonInfo(dataDir)
        observedPids.add(run1.pid)
        await helper.pairElectronDaemon(run1, partBFixtureId, cloudUrl, partBMachineId)
        await expect
          .poll(
            async () => {
              const st = await getCliState(page)
              return (st.runtime as any)?.e2ee?.workspaces?.find(
                (w: any) => w.workspaceId === workspaceId
              )
            },
            { timeout: 15_000 }
          )
          .toMatchObject({ state: 'unlocked' })

        const upgradeRecordHex = await helper.buildSignedUpgradeRecordHex(partBFixtureId, 99)
        const upgResp = await fetch(`${cloudUrl}/__control/upgrade-record`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ workspaceId, recordHex: upgradeRecordHex })
        })
        expect(upgResp.ok).toBe(true)

        const shut = await udsPost(run1, '/daemon-shutdown', {})
        expect(shut.status).toBe(200)
        await expect
          .poll(
            async () => {
              const run2 = await readDaemonInfo(dataDir).catch(() => undefined)
              return run2 && run2.pid !== run1.pid ? run2.pid : null
            },
            { timeout: 15_000 }
          )
          .not.toBeNull()
        const run2 = await readDaemonInfo(dataDir)
        observedPids.add(run2.pid)

        await expect
          .poll(
            async () => {
              const st = await getCliState(page)
              return (st.runtime as any)?.e2ee?.workspaces?.find(
                (w: any) => w.workspaceId === workspaceId
              )
            },
            { timeout: 15_000 }
          )
          .toMatchObject({
            state: 'upgrade_required',
            allowsSyncPulls: false,
            allowsWrites: false
          })
        const upgDoctor = JSON.parse(
          await runCommand(
            rustBin,
            ['doctor', '--daemon', '--json'],
            { ...process.env, LODY_DATA_DIR: dataDir },
            repoRoot,
            AbortSignal.timeout(5000)
          )
        )
        expect(
          upgDoctor?.e2ee?.workspaces?.find((w: any) => w.workspaceId === workspaceId)?.state
        ).toBe('upgrade_required')
        await assertRendererHealthy(page, pageErrors, reactErrors)
        await assertZeroWireViolations(cloudUrl)
      },
      async ({ sandbox, account, cloudUrl }) => {
        const { seedCliAccount } = await loadHarness()
        const resetCloud = await fetch(`${cloudUrl}/__control/reset-workspace`, { method: 'POST' })
        expect(resetCloud.ok).toBe(true)
        partBFixtureId = await helper.createOwnerFixture(
          cloudUrl,
          account,
          workspaceId,
          join(sandbox.root, 'custody-b')
        )
        seedCliAccount(sandbox.dataDir, { ...account, machineId: partBMachineId })
        return { seedAccount: false }
      }
    )
  } finally {
    await helper.close()
  }
})

test('Shell-3 three Rust startup SIGKILLs trip strict-mode fallback', async () => {
  await withDesktop(
    'Shell-3',
    async ({ page, dataDir, observedPids, cloudUrl }) => {
      const { readDaemonInfo } = await loadHarness()
      for (let attempt = 1; attempt <= 3; attempt++) {
        let nextPid: number | undefined
        await expect
          .poll(
            async () => {
              const run = await readDaemonInfo(dataDir).catch(() => undefined)
              if (!run || observedPids.has(run.pid)) return false
              nextPid = run.pid
              return true
            },
            { timeout: 15_000 }
          )
          .toBe(true)
        observedPids.add(nextPid!)
        process.kill(nextPid!, 'SIGKILL')
        await expect
          .poll(
            async () => {
              const state = await readFile(join(dataDir, 'rust-cli-crash-guard.json'), 'utf8')
                .then((contents) => JSON.parse(contents))
                .catch(() => null)
              return state?.crashTimestampsMs.length
            },
            { timeout: 15_000 }
          )
          .toBe(attempt)
      }
      await expect
        .poll(() => getCliState(page), { timeout: 15_000 })
        .toMatchObject({
          phase: 'fatal',
          message: expect.stringContaining('Node CLI fallback disabled')
        })
      const guardRaw = await readFile(join(dataDir, 'rust-cli-crash-guard.json'), 'utf8')
      const guard = JSON.parse(guardRaw)
      expect(typeof guard.trippedAtMs).toBe('number')
      expect(guard.crashTimestampsMs).toHaveLength(3)
      expect(observedPids.size).toBe(3)
      const violationsResp = await fetch(`${cloudUrl}/__audit/violations`)
      expect(violationsResp.ok).toBe(true)
      expect(await violationsResp.json()).toEqual([])
    },
    async ({ sandbox }) => {
      const barrierFile = join(sandbox.root, 'pre-health.barrier')
      await writeFile(barrierFile, 'hold-pre-health\n')
      return { extraEnv: { LODY_E2EE_PRE_HEALTH_BARRIER_FILE: barrierFile } }
    }
  )
})
