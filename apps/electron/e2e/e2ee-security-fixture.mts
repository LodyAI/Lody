/**
 * Node-side fixture for `e2ee-desktop-security.spec.ts`, run as a stdio JSON-RPC child
 * under the repository TS resolver (Playwright's transform cannot load `e2ee-core`).
 *
 * It owns the real HTTPS self-host (`mobile-selfhost-server.mts` over a real
 * sqlite-riverrun `lody-ec` bucket), the independent remote Rust daemons, the
 * `lody machine pair` processes and the data-plane controller of a daemon. The
 * Electron owner and its supervised daemon stay in the Playwright process.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'

const lib = await import('../../cli-rs/parity-e2e/e2ee-e2e-lib.mts')
const { startMobileSelfhostServer } =
  await import('../../cli-rs/parity-e2e/mobile-selfhost-server.mts')
const { DataPlaneTestClient, Flock, LoroDoc } = await import('../../cli-rs/parity-e2e/harness.mts')
const rig = await import('../../cli-rs/parity-e2e/e2ee-rig.mts')

type Server = Awaited<ReturnType<typeof startMobileSelfhostServer>>
type RunInfo = Awaited<ReturnType<typeof lib.readDaemonInfo>> & { dataPlaneSocketPath: string }
type Daemon = {
  env: Record<string, string>
  dataDir: string
  run: () => Promise<RunInfo>
  start?: () => Promise<number>
}
type Controller = {
  dp: InstanceType<typeof DataPlaneTestClient>
  workspaceId: string
  sessionId: string
  roomId: string
  sessionRoom: { scope: 'doc'; docId: string }
  userId: string
  peerId: string
}

const sandbox = lib.createIsolatedE2eeSandbox()
const canaries: Record<string, string> = {}
const daemons = new Map<string, Daemon>()
const controllers = new Map<string, Controller>()
let server: Server | undefined
let bins: { rustBin: string; acpBin: string } | undefined
let pair: { child: ChildProcess; exited: Promise<unknown> } | undefined

const hex = (n: number) => randomBytes(n).toString('hex')
const must = <T,>(value: T | undefined, what: string): T => {
  if (value === undefined) throw new Error(`${what} is not ready`)
  return value
}

function historyOf(dp: InstanceType<typeof DataPlaneTestClient>, roomId: string): any[] {
  const merged = new LoroDoc()
  for (const m of dp.messages as any[]) {
    if (
      (m.type === 'update' || m.type === 'joined') &&
      m.room?.scope === 'doc' &&
      m.room?.docId === roomId &&
      m.payload?.kind === 'doc-update' &&
      typeof m.payload?.dataBase64 === 'string'
    )
      merged.import(Buffer.from(m.payload.dataBase64, 'base64'))
  }
  return ((merged.toJSON() as any)?.history ?? []) as any[]
}

const ops: Record<string, (p: any) => Promise<unknown>> = {
  async start(p: { rustBin: string; acpBin: string }) {
    bins = p
    server = await startMobileSelfhostServer({
      port: 0,
      // Keep long-lived streams from exhausting Chromium's pairing connections.
      publicUrl: '',
      splitOrigins: true,
      certDir: join(sandbox.root, 'certs'),
      rustBin: p.rustBin,
      scriptedAcpBin: p.acpBin,
      startDaemon: false,
      seedE2ee: false,
      enableDaemonStreamsWs: true
    })
    return {
      ready: server.readyInfo,
      cliToken: server.cliToken,
      internalHttpOrigin: server.internalHttpOrigin,
      caCertPath: server.caCertPath,
      root: sandbox.root
    }
  },

  async canary(p: { label: string; text: string }) {
    canaries[p.label] = p.text
    const res = await fetch(`${must(server, 'server').internalHttpOrigin}/__audit/canaries`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ label: p.label, text: p.text })
    })
    if (res.status !== 201) throw new Error(`canary registration ${res.status}`)
    return null
  },

  /** Wire, attachment and at-rest relay gates: every value must be empty. */
  async audit() {
    const s = must(server, 'server')
    const get = async (path: string) => (await fetch(`${s.internalHttpOrigin}${path}`)).json()
    const relayRoot = dirname(s.dataDir)
    return {
      violations: await get('/__audit/violations'),
      plaintextAttachmentHits: await get('/__audit/plaintext-attachment-hits'),
      riverrunHits: await lib.scanDirectoryForCanaries(join(relayRoot, 'riverrun'), canaries),
      riverrunSqliteHits: (await lib.scanDirectoryForCanaries(relayRoot, canaries)).filter((hit) =>
        hit.path.includes('riverrun')
      )
    }
  },

  async convex(p: { kind: 'query' | 'mutation' | 'action'; path: string; args: unknown }) {
    const res = await fetch(`${must(server, 'server').internalHttpOrigin}/api/${p.kind}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: p.path, args: [p.args], format: 'convex_encoded_json' })
    })
    const json = (await res.json()) as { status: string; value?: unknown; errorMessage?: string }
    if (!res.ok || json.status !== 'success')
      throw new Error(`${p.path}: ${json.errorMessage ?? res.status}`)
    return json.value
  },

  /** An independent machine: own HOME, LODY_DATA_DIR and machineId, same account.
   * Its daemon is not started: `lody machine pair` runs offline on the machine. */
  async prepareMachine(p: { name: string; machineId: string; userId: string; email: string }) {
    const s = must(server, 'server')
    const dataDir = join(sandbox.root, p.name, 'data')
    // spawnRustDaemon pins HOME to this fixture's sandbox home, distinct from the
    // Electron owner's HOME; the pair command must share the daemon's.
    lib.seedCliAccount(dataDir, {
      userId: p.userId,
      email: p.email,
      cliToken: s.cliToken,
      machineId: p.machineId
    })
    const env = lib.isolatedEnvironment(sandbox.homeDir, dataDir, {
      LODY_AUTH_URL: s.internalHttpOrigin,
      LODY_AUTH_SITE_URL: s.internalHttpOrigin,
      LODY_SERVER_URL: s.internalHttpOrigin,
      LODY_LORO_STREAMS_BASE_URL: s.internalHttpOrigin,
      LODY_LORO_STREAMS_WS_ENABLED: 'true',
      LODY_E2EE_DEV_CUSTODY: '1',
      ...(s.caCertPath ? { LODY_CA_BUNDLE: s.caCertPath } : {})
    })
    let handle: Awaited<ReturnType<typeof lib.spawnRustDaemon>> | undefined
    daemons.set(p.name, {
      env,
      dataDir,
      run: async () => must(handle, `${p.name} daemon`).runInfo as RunInfo,
      start: async () => {
        handle = await lib.spawnRustDaemon({
          sandbox,
          binaryPath: must(bins, 'binaries').rustBin,
          cloudUrl: s.internalHttpOrigin,
          dataDir,
          devCustody: true,
          extraEnv: {
            LODY_LORO_STREAMS_WS_ENABLED: 'true',
            ...(s.caCertPath ? { LODY_CA_BUNDLE: s.caCertPath } : {})
          }
        })
        return handle.pid
      }
    })
    return { dataDir }
  },

  async startDaemon(p: { name: string }) {
    const d = must(daemons.get(p.name), p.name)
    return { pid: await must(d.start, `${p.name} start`)() }
  },

  /** Register a daemon this fixture did not spawn (the Electron-supervised one). */
  async attachDaemon(p: { name: string; dataDir: string; homeDir: string }) {
    daemons.set(p.name, {
      dataDir: p.dataDir,
      env: { ...lib.isolatedEnvironment(p.homeDir, p.dataDir), LODY_E2EE_DEV_CUSTODY: '1' },
      run: async () =>
        JSON.parse(await readFile(join(p.dataDir, 'run/daemon.json'), 'utf8')) as RunInfo
    })
    const run = await must(daemons.get(p.name), p.name).run()
    return { pid: run.pid }
  },

  async doctor(p: { name: string }) {
    const d = must(daemons.get(p.name), p.name)
    return JSON.parse(
      await lib.runCommand(
        must(bins, 'binaries').rustBin,
        ['doctor', '--daemon', '--json'],
        d.env,
        lib.repoRoot,
        AbortSignal.timeout(10_000)
      )
    )
  },

  /** Starts `lody machine pair --offer <token> --json` on a daemon's machine and
   * resolves at the pre-claim confirmation, while the command still waits. */
  async pairStart(p: { name: string; offer: string }) {
    const d = must(daemons.get(p.name), p.name)
    const child = spawn(
      must(bins, 'binaries').rustBin,
      ['machine', 'pair', '--offer', p.offer, '--json'],
      { env: d.env, stdio: ['ignore', 'pipe', 'pipe'] }
    )
    const stderr: string[] = []
    let stdout = ''
    child.stdout!.setEncoding('utf8').on('data', (c: string) => (stdout += c))
    const exited = new Promise<{ code: number | null; stdout: string; stderr: string[] }>((done) =>
      child.once('exit', (code) => done({ code, stdout, stderr }))
    )
    pair = { child, exited }
    sandbox.own(async () => {
      if (child.exitCode === null) child.kill('SIGKILL')
      await exited
    })
    const waiting = await new Promise<any>((done, fail) => {
      createInterface({ input: child.stderr! }).on('line', (line) => {
        stderr.push(line)
        try {
          const parsed = JSON.parse(line)
          if (parsed?.status === 'waitingForApproval') done(parsed)
        } catch {}
      })
      void exited.then((r) => fail(new Error(`pair exited early: ${JSON.stringify(r)}`)))
    })
    return { waiting, stderr: [...stderr], pid: child.pid, exitCode: child.exitCode }
  },

  async pairFinish() {
    return await must(pair, 'pair').exited
  },

  async setupProject(p: { name: string; machineId: string; workspaceId: string }) {
    const d = must(daemons.get(p.name), p.name)
    return rig.journeyDeps.setupMachineProjectAndScriptedAcp({
      rig: {
        workspaceId: p.workspaceId,
        sandbox,
        acpBin: must(bins, 'binaries').acpBin,
        rng: { hex }
      },
      run: await d.run(),
      machineId: p.machineId,
      configId: `cfg-${p.name}-${hex(3)}`,
      projectRootParent: join(sandbox.root, 'projects', p.name)
    })
  },

  /** Whether `name`'s encrypted meta lists `machineId` (bidirectional machine sync). */
  async seesMachine(p: { name: string; workspaceId: string; machineId: string }) {
    const run = await must(daemons.get(p.name), p.name).run()
    const dp = new DataPlaneTestClient(run.dataPlaneSocketPath, run.token)
    await dp.connect()
    try {
      const snap = await dp.join(p.workspaceId, `see-${hex(3)}`, { scope: 'meta' })
      const flock = new Flock('see')
      if (snap.payload?.bundle) flock.importJson(snap.payload.bundle)
      return Boolean(flock.get(['m', `machine-${p.machineId}`, 'id']))
    } finally {
      dp.close()
    }
  },

  async openController(p: {
    name: string
    workspaceId: string
    machineId: string
    userId: string
    cfgId: string
    localProjectId: string
    repoDir: string
  }) {
    const run = await must(daemons.get(p.name), p.name).run()
    const dp = new DataPlaneTestClient(run.dataPlaneSocketPath, run.token)
    await dp.connect()
    const sessionId = `sess_ctrl_${hex(6)}`
    const peerId = `ctrl-${hex(3)}`
    const opened = await rig.seedLoroSessionMetaAndOpen({
      dp,
      workspaceId: p.workspaceId,
      peerId,
      sessionId,
      machineId: p.machineId,
      userId: p.userId,
      cfgId: p.cfgId,
      localProjectId: p.localProjectId,
      repoDir: p.repoDir
    })
    controllers.set(p.name, {
      dp,
      workspaceId: p.workspaceId,
      sessionId,
      roomId: opened.roomId,
      sessionRoom: opened.sessionRoom as Controller['sessionRoom'],
      userId: p.userId,
      peerId
    })
    sandbox.own(async () => dp.close())
    return { sessionId }
  },

  /** One controller turn through the daemon's real ACP host; returns the reply text. */
  async turn(p: {
    name: string
    prompt: string
    turnId?: string
    e2eeIntent?: string
    timeoutMs?: number
  }) {
    const c = must(controllers.get(p.name), `${p.name} controller`)
    const res = await rig.runLoroTurnAndWaitReply({
      deps: rig.journeyDeps,
      dp: c.dp,
      workspaceId: c.workspaceId,
      peerId: c.peerId,
      sessionId: c.sessionId,
      roomId: c.roomId,
      sessionRoom: c.sessionRoom,
      userId: c.userId,
      prompt: p.prompt,
      turnId: p.turnId ?? `t-${hex(4)}`,
      e2eeIntent: p.e2eeIntent,
      timeoutMs: p.timeoutMs ?? 30_000
    })
    return { text: rig.assistantText(res.replyEntry) }
  },

  /** A `lody` MCP tool call made by the controller's scripted agent. */
  async mcp(p: {
    name: string
    tool: string
    args: Record<string, unknown>
    turnId?: string
    e2eeIntent?: string
    timeoutMs?: number
  }) {
    const { text } = (await ops.turn({
      name: p.name,
      prompt: `[SCRIPTED:MCP_CALL:lody:${p.tool}:${JSON.stringify(p.args)}]`,
      turnId: p.turnId,
      e2eeIntent: p.e2eeIntent,
      timeoutMs: p.timeoutMs ?? 40_000
    })) as { text: string }
    const raw = rig.parseMcpCallRaw(text, 'lody', p.tool)
    let parsed: unknown = raw
    if (raw.startsWith('accepted:') || raw.startsWith('rejected:')) {
      try {
        parsed = JSON.parse(raw.slice(raw.indexOf(':') + 1))
      } catch {}
    }
    return { raw, parsed }
  },

  async controllerHistory(p: { name: string }) {
    const c = must(controllers.get(p.name), `${p.name} controller`)
    await c.dp.join(c.workspaceId, c.peerId, c.sessionRoom)
    return historyOf(c.dp, c.roomId)
  },

  /** Canary hits in a machine's local data dir (any encoding the scanner knows). */
  async scanMachine(p: { name: string; labels: string[] }) {
    const d = must(daemons.get(p.name), p.name)
    return lib.scanDirectoryForCanaries(
      d.dataDir,
      Object.fromEntries(p.labels.map((label) => [label, must(canaries[label], label)]))
    )
  },

  async writeFile(p: { path: string; base64: string }) {
    mkdirSync(dirname(p.path), { recursive: true })
    writeFileSync(p.path, Buffer.from(p.base64, 'base64'))
    return null
  },

  async close() {
    for (const c of controllers.values()) c.dp.close()
    await sandbox.close()
    await server?.close()
    return null
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  if (!line.trim()) return
  const { id, op, params } = JSON.parse(line) as { id: number; op: string; params: unknown }
  const handler = ops[op]
  void (handler ? handler(params) : Promise.reject(new Error(`unknown op ${op}`))).then(
    (result) => process.stdout.write(`${JSON.stringify({ id, ok: true, result })}\n`),
    (error: unknown) =>
      process.stdout.write(
        `${JSON.stringify({ id, ok: false, error: error instanceof Error ? (error.stack ?? error.message) : String(error) })}\n`
      )
  )
})
rl.on('close', () => {
  void ops.close({}).finally(() => process.exit(0))
})
