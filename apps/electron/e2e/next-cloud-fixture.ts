import { fork, type ChildProcess } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const electronDir = resolve(__dirname, '..')
const runnerPath = resolve(electronDir, '../cli-rs/parity-e2e/next-cloud-runner.mts')
const resolveHook = resolve(electronDir, 'scripts/node-test-ts-resolve.mjs')
const e2eeLib = () => import('../../cli-rs/parity-e2e/e2ee-e2e-lib.mts')

export interface NextCloudHistoryMessage {
  id: string
  role: 'user' | 'assistant'
  text: string
}

export interface NextCloudHistorySeed {
  workspaceId: string
  sessionId: string
  title: string
  messages: NextCloudHistoryMessage[]
}

export interface NextCloudRunnerInfo {
  convexUrl: string
  workspaceId: string
  workspaceSlug: string
  testAccount: {
    email: string
    password: string
    userId: string
  }
  machineId: string
  daemonPid: number | null
}

export interface NextCloudFixtureOptions {
  appServerBin: string
  rustCliBin: string
  scriptedAcpBin: string
  /** Starts an owned synthetic Rust daemon bound to the self-host workspace. */
  startDaemon?: boolean
  /** With 'pairing', leave the isolated desktop unpaired until its native prompt. */
  encrypted?: boolean | 'pairing'
}

type RunnerReply =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: string }

async function stopRunner(child: ChildProcess, graceful: boolean) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
  await new Promise<void>((done, fail) => {
    const terminate = setTimeout(() => child.kill('SIGTERM'), graceful ? 5000 : 0)
    const kill = setTimeout(() => child.kill('SIGKILL'), 30000)
    const expired = setTimeout(() => fail(new Error('next-cloud-runner shutdown timed out')), 35000)
    child.once('exit', () => {
      clearTimeout(terminate)
      clearTimeout(kill)
      clearTimeout(expired)
      done()
    })
  })
}

function buildRunnerEnv(options: NextCloudFixtureOptions): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.NODE_OPTIONS
  env.LODY_APP_SERVER_BIN = options.appServerBin
  env.LODY_PARITY_RUST_BIN = options.rustCliBin
  env.LODY_SCRIPTED_ACP_BIN = options.scriptedAcpBin
  env.LODY_DISABLE_SHELL_ENV = '1'
  if (process.env.RIVERRUN_SQLITE_BIN) {
    env.RIVERRUN_SQLITE_BIN = process.env.RIVERRUN_SQLITE_BIN
  }
  return env
}

/**
 * Isolated Node IPC client for `apps/cli-rs/parity-e2e/next-cloud-runner.mts`.
 * Keeps `mobile-selfhost-server.mts` and `next-cloud-seed.mts` out of
 * Playwright's TypeScript transpiler (which mishandles TS `declare`).
 */
export async function createNextCloudFixture(options: NextCloudFixtureOptions) {
  const { allocateE2eeHostEndpoint, createIsolatedE2eeSandbox, assertProcessGone } = await e2eeLib()
  const box = createIsolatedE2eeSandbox()
  const profileDir = join(box.root, 'profile')
  await mkdir(profileDir, { recursive: true })

  let child: ChildProcess | undefined
  let nextId = 1
  let closing: Promise<void> | undefined
  let closed = false
  const pending = new Map<
    number,
    {
      resolve: (value: unknown) => void
      reject: (err: Error) => void
      timer: ReturnType<typeof setTimeout>
    }
  >()

  const rejectAll = (code: string) => {
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer)
      pending.delete(id)
      entry.reject(new Error(`next-cloud-runner ${code}`))
    }
  }

  try {
    const proc = fork(runnerPath, [], {
      cwd: electronDir,
      execArgv: ['--no-use-env-proxy', '--import', resolveHook],
      env: { ...buildRunnerEnv(options), ...(options.encrypted ? box.env() : {}) },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc']
    })
    child = proc
    // Consume pipes even when no diagnostics are wanted. Forward only a
    // module location, never process output containing account material.
    proc.stderr?.on('data', (chunk: Buffer) => {
      const where =
        /\b(next-cloud-(?:encrypted|runner|seed)|mobile-selfhost-server|harness)\.mts:\d+:\d+\b/.exec(
          chunk.toString('utf8')
        )
      if (where) console.info('Cloud fixture failure at', where[0])
    })
    proc.on('message', (raw: unknown) => {
      if (!raw || typeof raw !== 'object') return
      const msg = raw as Partial<RunnerReply>
      if (typeof msg.id !== 'number') return
      const entry = pending.get(msg.id)
      if (!entry) return
      clearTimeout(entry.timer)
      pending.delete(msg.id)
      if (msg.ok === true) {
        entry.resolve(msg.result)
      } else {
        entry.reject(new Error(typeof msg.error === 'string' ? msg.error : 'runner_failed'))
      }
    })
    proc.once('error', () => rejectAll('error'))
    proc.once('disconnect', () => rejectAll('disconnected'))
    proc.once('exit', (code, signal) => rejectAll(`exited(${signal ?? code ?? 'unknown'})`))

    const rpc = <T>(payload: Record<string, unknown>, timeoutMs: number): Promise<T> => {
      if (closed || !proc.connected) {
        return Promise.reject(new Error('next-cloud-runner closed'))
      }
      const id = nextId++
      return new Promise<T>((resolveCall, rejectCall) => {
        const timer = setTimeout(() => {
          pending.delete(id)
          rejectCall(new Error(`next-cloud-runner timeout(${String(payload.op)})`))
        }, timeoutMs)
        pending.set(id, {
          resolve: (value) => resolveCall(value as T),
          reject: rejectCall,
          timer
        })
        proc.send({ id, ...payload }, (err) => {
          if (!err) return
          const entry = pending.get(id)
          if (!entry) return
          clearTimeout(entry.timer)
          pending.delete(id)
          entry.reject(new Error('next-cloud-runner send_failed'))
        })
      })
    }

    const readyInfo = await rpc<NextCloudRunnerInfo>(
      { op: 'start', startDaemon: options.startDaemon ?? false },
      90000
    )

    const buildEnv = async (next: boolean): Promise<Record<string, string>> =>
      box.env({
        ...(await allocateE2eeHostEndpoint()),
        LODY_NEXT: next ? '1' : '',
        LODY_DESKTOP_APP_SERVER: '1',
        LODY_APP_SERVER_BIN: options.appServerBin,
        LODY_RUST_CLI_BIN: options.rustCliBin,
        LODY_SCRIPTED_ACP_BIN: options.scriptedAcpBin,
        LODY_CLI_RUNTIME: 'rust-strict',
        LODY_E2E_SHOW_WINDOW: '1',
        LODY_E2E_SELFHOST_URL: readyInfo.convexUrl,
        LODY_E2EE_DEV_CUSTODY: '1',
        LODY_ELECTRON_PLAINTEXT_AUTH_STORAGE: '1',
        LODY_ELECTRON_USER_DATA_DIR: profileDir,
        LODY_ELECTRON_DISABLE_SHELL_ENV: '1',
        LODY_ELECTRON_DISABLE_SYSTEM_PROXY_ENV: '1'
      })

    const close = (): Promise<void> => {
      return (closing ??= (async () => {
        try {
          if (proc.connected) await rpc<boolean>({ op: 'close' }, options.encrypted ? 45000 : 20000)
        } finally {
          closed = true
          rejectAll('closed')
          if (proc.connected) proc.disconnect()
          await stopRunner(proc, true).finally(() => box.close())
        }
      })())
    }

    return {
      box,
      readyInfo,
      profileDir,
      consoleLogPath: join(box.root, 'console.log'),
      buildEnv,
      observe: (phase: 'sent' | 'stopped') =>
        rpc<NextCloudHistorySeed>({ op: 'observe', phase }, 45000),
      observeCreation: (sessionId: string) =>
        rpc<NextCloudHistorySeed>({ op: 'observeCreation', sessionId }, 45000),
      seed: () =>
        rpc<NextCloudHistorySeed>(
          {
            op:
              options.encrypted === 'pairing'
                ? 'pairingStart'
                : options.encrypted
                  ? 'encryptedStart'
                  : 'seed'
          },
          options.encrypted ? 90000 : 60000
        ),
      seedDirectory: () => rpc<boolean>({ op: 'seedDirectory' }, 30000),
      pairingSocket: () => rpc<string>({ op: 'pairingSocket' }, 10000),
      auditEncrypted: async () => {
        const ok = await rpc<boolean>({ op: 'encryptedAudit' }, 30000)
        if (!ok) throw new Error('encrypted_audit_failed')
      },
      revoke: async (): Promise<void> => {
        const ok = await rpc<boolean>({ op: 'revoke' }, 30000)
        if (ok !== true) throw new Error('revoke_failed')
      },
      assertProcessGone,
      close
    }
  } catch (error) {
    closed = true
    rejectAll('aborted')
    try {
      if (child) await stopRunner(child, false)
    } finally {
      await box.close()
    }
    throw error
  }
}

export type NextCloudFixture = Awaited<ReturnType<typeof createNextCloudFixture>>
