import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import {
  _electron,
  expect,
  test,
  type ElectronApplication,
  type Page
} from '../../../e2e/node_modules/@playwright/test'
import type { ElectronCliState } from '../../../packages/shared/src/electron-ipc.ts'
import type { TestAccount } from '../../cli-rs/parity-e2e/e2ee-e2e-lib.mts'

const loadHarness = () => import('../../cli-rs/parity-e2e/e2ee-e2e-lib.mts')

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
  }) => Promise<void>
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
      const cloudUrl = process.env.VITE_CONVEX_DEPLOY_URL
      if (!account || !binaryPath || !cloudUrl) {
        throw new Error('Run this suite with pnpm e2e:e2ee-rust-headless')
      }
      assertLoopback(cloudUrl)
      seedCliAccount(sandbox.dataDir, { ...account, machineId: randomUUID() })
      const profile = join(sandbox.root, 'electron-user-data')
      app = await _electron.launch({
        cwd: electronDir,
        executablePath: electron,
        env: sandbox.env({
          ...(await allocateE2eeHostEndpoint()),
          LODY_CLI_RUNTIME: 'rust',
          LODY_RUST_CLI_BIN: binaryPath,
          LODY_E2EE_DEV_CUSTODY: '1',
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
          '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost',
          ...(process.platform === 'linux' && process.env.CI ? ['--no-sandbox'] : [])
        ],
        timeout: 30_000
      })
      bundle.record('electron-launched', { pid: app.process().pid })
      page = await app.firstWindow()
      await run({ app, page, dataDir: sandbox.dataDir, observedPids })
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
        await app?.close()
        const electronPid = app?.process().pid
        if (electronPid) assertProcessGone(electronPid)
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

test('Shell-1 real preload IPC reports a Rust daemon owned by Electron, and quit reaps it', async () => {
  await withDesktop('Shell-1', async ({ app, page, dataDir, observedPids }) => {
    await expect
      .poll(() => getCliState(page))
      .toMatchObject({
        phase: 'running',
        runtimeOwnership: 'owned',
        runtime: { supervisor: { pid: app.process().pid, launchMode: 'electron' } }
      })
    const { readDaemonInfo, readDaemonHealth } = await loadHarness()
    const state = await getCliState(page)
    const run = await readDaemonInfo(dataDir)
    expect(run.pid).toBe(state.runtime?.pid)
    observedPids.add(run.pid)
    expect(await readDaemonHealth(run)).toBe(200)
    expect(
      await app
        .browserWindow(page)
        .then(async (window) => await window.evaluate((browserWindow) => browserWindow.isVisible()))
    ).toBe(false)
  })
})

test('Shell-2 recovery page reports incompatible local data, upgrade required and machine revocation', async () => {
  test.fixme(
    true,
    'E0-2b supplies the paired workspace, incompatible local store and signed ledger inputs after E2-3b'
  )
  await withDesktop('Shell-2', async ({ page }) => {
    await expect(page.getByTestId('workspace-admission-back')).toBeVisible()
    await expect(page.getByTestId('e2ee-upgrade-required-panel')).toBeVisible()
    await expect(page.getByTestId('workspace-device-revoked')).toBeVisible()
  })
})

test('Shell-3 three Rust startup SIGKILLs trip strict-mode fallback', async () => {
  test.fixme(
    true,
    'E0-2b supplies a pre-health startup barrier so ready daemons do not clear the crash streak'
  )
  await withDesktop('Shell-3', async ({ page, dataDir, observedPids }) => {
    const { readDaemonInfo } = await loadHarness()
    for (let attempt = 1; attempt <= 3; attempt++) {
      // The fixture must hold each real daemon after publication and before the healthy probe.
      let nextPid: number | undefined
      await expect
        .poll(async () => {
          const run = await readDaemonInfo(dataDir).catch(() => undefined)
          if (!run || observedPids.has(run.pid)) return false
          nextPid = run.pid
          return true
        })
        .toBe(true)
      observedPids.add(nextPid!)
      process.kill(nextPid!, 'SIGKILL')
      await expect
        .poll(async () => {
          const state = await readFile(join(dataDir, 'rust-cli-crash-guard.json'), 'utf8')
            .then((contents) => JSON.parse(contents))
            .catch(() => null)
          return state?.crashTimestampsMs.length
        })
        .toBe(attempt)
    }
    await expect
      .poll(() => getCliState(page))
      .toMatchObject({
        phase: 'fatal',
        message: expect.stringContaining('Node CLI fallback disabled')
      })
  })
})
