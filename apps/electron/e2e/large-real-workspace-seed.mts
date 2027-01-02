import { randomUUID } from 'node:crypto'
import { request as httpRequest } from 'node:http'
import { join } from 'node:path'

export interface UploadedImageMeta {
  imageId: string
  fileName: string
  sizeBytes: number
}

export interface RealScaleSeedOptions {
  totalSessions?: number
  largeMessageCount?: number
  /** Approximate raw content bytes per tool-bearing round (calibrated so SQLite DB ~1 GB at 2000 sessions). */
  toolPayloadBytes?: number
  roostConcurrency?: number
  loroConcurrency?: number
  seed?: number
}

export interface RealScaleSeedResult {
  workspaceId: string
  totalSessions: number
  roostSessionIds: string[]
  loroSessionIds: string[]
  largeSessionId: string
  largeMessageCount: number
  buriedRoostId: string
  buriedLoroId: string
  buriedRoostTitle: string
  buriedLoroTitle: string
  searchNeedles: {
    roostRecentId: string
    roostRecentNeedle: string
    roostOldId: string
    roostOldNeedle: string
    loroRecentId: string
    loroRecentNeedle: string
    loroOldId: string
    loroOldNeedle: string
  }
  totalRounds: number
  totalMessages: number
  approxRawBytes: number
  roundCountsBySession: Record<string, number>
}

export const LARGE_SESSION_ID = 'scale-roost-large-10k'
export const BURIED_ROOST_TITLE = 'Deep Real Needle Roost Archive 0010'
export const BURIED_LORO_TITLE = 'Deep Real Needle Loro Archive 0011'

const WORD_POOL = [
  'workspace',
  'projection',
  'snapshot',
  'checkpoint',
  'outbox',
  'receipt',
  'partition',
  'dispatcher',
  'admission',
  'transaction',
  'cursor',
  'index',
  'frontier',
  'manifest',
  'envelope',
  'scheduler',
  'backpressure',
  'streaming',
  'protocol',
  'replication',
  'compaction',
  'hydration',
  'telemetry',
  'resolver',
  'registry',
  'pipeline',
  'handler',
  'verifier',
  'serializer',
  'transport',
  'subscriber',
  'lifecycle',
  'boundary',
  'isolation',
  'recovery',
  'invariant',
  'pagination',
  'coalescing',
  'benchmark',
  'latency',
  'sqlite',
  'roost',
  'flock',
  'canonical',
  'renderer',
  'electron',
  'rust',
  'typescript'
] as const

const FILE_DIRS = [
  'apps/cli-rs/crates/lody-client/src/desktop_workspace',
  'apps/cli-rs/bins/lody-app-server/src/next',
  'packages/components/src/providers',
  'packages/components/src/components',
  'packages/shared/src/node',
  'apps/electron/src/renderer/src'
] as const

function createRng(seed: number): () => number {
  let state = seed >>> 0
  if (state === 0) state = 0x9e3779b9
  return () => {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    return state >>> 0
  }
}

function makeVariedText(rng: () => number, targetBytes: number, prefix: string): string {
  const parts: string[] = [prefix]
  let len = prefix.length
  let line = 0
  while (len < targetBytes) {
    const w1 = WORD_POOL[rng() % WORD_POOL.length]!
    const w2 = WORD_POOL[rng() % WORD_POOL.length]!
    const w3 = WORD_POOL[rng() % WORD_POOL.length]!
    const h = (rng() >>> 0).toString(16).padStart(8, '0')
    const chunk = `\n[${String(line).padStart(3, '0')}] ${w1}_${w2}=${h} (${w3} val=${rng() % 99991})`
    parts.push(chunk)
    len += chunk.length
    line += 1
  }
  return parts.join('')
}

function makeCodeSnippet(rng: () => number, targetBytes: number, filePath: string): string {
  const parts: string[] = [`// ${filePath}\n`]
  let len = parts[0]!.length
  let fnIdx = 0
  while (len < targetBytes) {
    const w1 = WORD_POOL[rng() % WORD_POOL.length]!
    const w2 = WORD_POOL[rng() % WORD_POOL.length]!
    const tag = (rng() >>> 0).toString(36)
    const block = `export function ${w1}_${w2}_${fnIdx}_${tag}(v: number): number {\n  const x = (v ^ 0x${(rng() >>> 0).toString(16)}) + ${rng() % 4096};\n  return Math.imul(x, ${(rng() % 997) | 1}) >>> 0;\n}\n`
    parts.push(block)
    len += block.length
    fnIdx += 1
  }
  return parts.join('')
}

export function buildRealSessionEntries(args: {
  sessionId: string
  sessionIdx: number
  isRoost: boolean
  roundCount: number
  toolPayloadBytes: number
  userId: string
  baseMs: number
  seed: number
}): {
  entries: Array<Record<string, unknown>>
  rawBytes: number
  needleAtRound: Map<number, string>
} {
  const { sessionId, sessionIdx, isRoost, roundCount, toolPayloadBytes, userId, baseMs, seed } =
    args
  const rng = createRng(seed ^ Math.imul(sessionIdx + 1, 2654435761) ^ (isRoost ? 0x51a7 : 0x2c9b))
  const pad = String(sessionIdx).padStart(4, '0')
  const kindTag = isRoost ? 'r' : 'l'
  const entries: Array<Record<string, unknown>> = []
  const needleAtRound = new Map<number, string>()
  let rawBytes = 0

  const needleRounds = new Set([2, Math.floor(roundCount / 2), Math.max(0, roundCount - 2)])
  for (let r = 0; r < roundCount; r += 1) {
    const rPad = String(r).padStart(4, '0')
    const userIdMsg = `rs-${kindTag}-${pad}-u-${rPad}`
    const asstIdMsg = `rs-${kindTag}-${pad}-a-${rPad}`
    const uTs = new Date(baseMs + r * 4_000).toISOString()
    const aTs = new Date(baseMs + r * 4_000 + 1_500).toISOString()

    let needleText = ''
    if (needleRounds.has(r)) {
      const needle = `realneedle_${kindTag}_${pad}_r${rPad}`
      needleAtRound.set(r, needle)
      needleText = ` marker=${needle}`
    }

    const dir = FILE_DIRS[rng() % FILE_DIRS.length]!
    const filePath = `${dir}/${WORD_POOL[rng() % WORD_POOL.length]}_${pad}_${r}.ts`
    const userText =
      `Inspect ${filePath} for ${WORD_POOL[rng() % WORD_POOL.length]} regression ` +
      `case #${pad}.${rPad}${needleText} (seed=${(rng() >>> 0).toString(16)}).`
    const userEntry: Record<string, unknown> = {
      id: userIdMsg,
      role: 'user',
      userId,
      author: { v: 1, kind: 'human', userId, name: 'Ada Lovelace' },
      timestamp: uTs,
      status: 'handled',
      finished: true,
      fileDiff: [],
      inputConfig: { prompt: userText },
      items: [{ type: 'text', text: userText }]
    }
    entries.push(userEntry)
    rawBytes += userText.length + 220

    const includeTool = r % 2 === 0 || r === roundCount - 1
    const asstText = makeVariedText(
      rng,
      includeTool ? 320 : Math.min(900, Math.max(320, Math.floor(toolPayloadBytes * 0.25))),
      `Analysis for ${filePath} turn ${rPad}:${needleText}`
    )
    const items: Array<Record<string, unknown>> = [{ type: 'text', text: asstText }]
    rawBytes += asstText.length + 260

    if (includeTool) {
      const kindIdx = rng() % 3
      const tcId = `tc-${kindTag}-${pad}-${rPad}`
      const payload =
        kindIdx === 0
          ? makeCodeSnippet(rng, toolPayloadBytes, filePath)
          : makeVariedText(
              rng,
              toolPayloadBytes,
              kindIdx === 1
                ? `diff --git a/${filePath} b/${filePath}`
                : `$ rg ${WORD_POOL[rng() % WORD_POOL.length]} ${dir}`
            )
      const toolKind = kindIdx === 0 ? 'read' : kindIdx === 1 ? 'edit' : 'execute'
      const toolTitle =
        kindIdx === 0
          ? `Read ${filePath}`
          : kindIdx === 1
            ? `Edit ${filePath}`
            : `Run check-${pad}-${rPad}`
      items.push({
        type: 'tool_call',
        toolCallId: tcId,
        title: toolTitle,
        kind: toolKind,
        status: 'completed',
        rawInput:
          toolKind === 'execute'
            ? { command: `cargo test check_${pad}_${rPad}` }
            : { path: filePath, sessionId },
        rawOutput: { bytes: payload.length, exitCode: 0, text: payload.slice(0, 240) },
        content: [{ type: 'text', text: payload }],
        ...(toolKind !== 'execute'
          ? { locations: [{ path: filePath, line: (rng() % 300) + 1 }] }
          : {})
      })
      rawBytes += payload.length + 340
    }

    entries.push({
      id: asstIdMsg,
      role: 'assistant',
      userTurnId: userIdMsg,
      timestamp: aTs,
      finished: true,
      status: 'handled',
      modelInfo: { modelId: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5' },
      tokenUsage: {
        inputTokens: 200 + (rng() % 1800),
        outputTokens: 80 + (rng() % 900),
        cacheReadInputTokens: 400 + (rng() % 1200)
      },
      fileDiff: [],
      items
    })
  }

  return { entries, rawBytes, needleAtRound }
}

export function buildLargeRoostBatch(args: {
  start: number
  count: number
  totalCount: number
  userId: string
  image: UploadedImageMeta
  baseMs: number
}): Array<Record<string, unknown>> {
  const { start, count, totalCount, userId, image, baseMs } = args
  const out: Array<Record<string, unknown>> = []
  const rng = createRng(0x10a1e000 + start)
  for (let offset = 0; offset < count; offset += 1) {
    const i = start + offset
    const pad = String(i).padStart(5, '0')
    const id = `scale-msg-${pad}`
    const timestamp = new Date(baseMs + i * 1000).toISOString()
    if (i % 2 === 0) {
      const hasImage = i % 500 === 0 || i === totalCount - 2
      const text = `Scale user turn #${pad} synthetic prompt (${(rng() >>> 0).toString(16)})`
      const items: Array<Record<string, unknown>> = [{ type: 'text', text }]
      if (hasImage) {
        items.push({
          type: 'image',
          imageId: image.imageId,
          transport: 'r2',
          mimeType: 'image/png',
          fileName: image.fileName,
          sizeBytes: image.sizeBytes
        })
      }
      out.push({
        id,
        role: 'user',
        userId,
        author: { v: 1, kind: 'human', userId, name: 'Ada Lovelace' },
        timestamp,
        status: 'handled',
        finished: true,
        fileDiff: [],
        inputConfig: { prompt: text, ...(hasImage ? { inputBlocks: items } : {}) },
        items
      })
    } else {
      const parent = `scale-msg-${String(i - 1).padStart(5, '0')}`
      const text = `Scale assistant reply #${pad} synthetic response (${(rng() >>> 0).toString(16)})`
      const items: Array<Record<string, unknown>> = [{ type: 'text', text }]
      if (i % 25 === 1) {
        const snippet = makeVariedText(rng, 420, `Loaded src/mod_${pad}.ts`)
        items.push({
          type: 'tool_call',
          toolCallId: `tc-scale-${pad}`,
          title: `Read file-${pad}.ts`,
          kind: 'read',
          status: 'completed',
          rawInput: { path: `src/mod_${pad}.ts` },
          rawOutput: { lines: 120 },
          content: [{ type: 'text', text: snippet }],
          locations: [{ path: `src/mod_${pad}.ts`, line: 1 }]
        })
      }
      if (i % 200 === 1) {
        items.push({
          type: 'tool_call',
          toolCallId: `tc-perm-${pad}`,
          title: `Approve check #${pad}`,
          kind: 'execute',
          status: 'completed',
          rawInput: { command: `echo check-${pad}` },
          rawOutput: { exitCode: 0 },
          permissionRequest: {
            requestId: `perm-scale-${pad}`,
            options: [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }],
            outcome: { outcome: 'selected', optionId: 'allow_once' }
          }
        })
      }
      if (i % 250 === 1) {
        items.push({
          type: 'subagent_task',
          taskId: `subtask-scale-${pad}`,
          sessionId: `child-scale-${pad}`,
          status: 'completed',
          title: `Subtask #${pad}`,
          subagentType: 'research',
          description: `Background audit ${pad}`,
          summary: `Audit ${pad} clean.`,
          usage: { inputTokens: 100, outputTokens: 40 }
        })
      }
      out.push({
        id,
        role: 'assistant',
        userTurnId: parent,
        timestamp,
        finished: true,
        status: 'handled',
        modelInfo: { modelId: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5' },
        tokenUsage: {
          inputTokens: 100 + (i % 900),
          outputTokens: 50 + (i % 300),
          cacheReadInputTokens: 200
        },
        fileDiff: [],
        items
      })
    }
  }
  return out
}

async function runPool<T>(
  items: T[],
  concurrency: number,
  fn: (item: T, idx: number) => Promise<void>
) {
  let cursor = 0
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const idx = cursor++
      if (idx >= items.length) break
      await fn(items[idx]!, idx)
    }
  })
  await Promise.all(workers)
}

export async function seedLargeRealWorkspace(args: {
  server: {
    riverrunOrigin: string
    dataDir: string
    projectDir: string
    readyInfo: {
      convexUrl: string
      workspaceId: string
      machineId: string
      localProjectId?: string
      agentConfigId: string
      agentType: string
      testAccount: { userId: string }
    }
  }
  readDaemonInfo: (dataDir: string) => Promise<{ controlSocketPath: string; token: string }>
  Flock: new (peerId: string) => {
    set(path: unknown[], value: unknown): void
    free?: () => void
  }
  LoroDoc: new () => {
    getList(name: string): { push(value: unknown): void }
    commit(): void
    free?: () => void
  }
  streamsFlock: {
    StreamsCrdt: new (opts: Record<string, unknown>) => {
      join(): Promise<void>
      sync(): Promise<{ ok: boolean }>
      close?: () => Promise<void>
    }
    createFlockAdapter: (flock: unknown) => unknown
  }
  streamsLoro: {
    StreamsCrdt: new (opts: Record<string, unknown>) => {
      join(): Promise<void>
      sync(): Promise<{ ok: boolean }>
      close?: () => Promise<void>
    }
    createLoroDocAdapter: (doc: unknown) => unknown
  }
  streamsSnapshotCodec: unknown
  largeImg: UploadedImageMeta
  options?: RealScaleSeedOptions
}): Promise<RealScaleSeedResult> {
  const {
    server,
    readDaemonInfo,
    Flock,
    LoroDoc,
    streamsFlock,
    streamsLoro,
    streamsSnapshotCodec,
    largeImg,
    options = {}
  } = args

  const totalSessions =
    options.totalSessions ?? Number(process.env.LODY_REAL_SCALE_SESSIONS || 2000)
  const largeMessageCount =
    options.largeMessageCount ?? Number(process.env.LODY_REAL_SCALE_LARGE_MESSAGES || 10000)
  const toolPayloadBytes =
    options.toolPayloadBytes ?? Number(process.env.LODY_REAL_SCALE_TOOL_BYTES || 11000)
  const roostConcurrency = options.roostConcurrency ?? 6
  const loroConcurrency = options.loroConcurrency ?? 12
  const seed = options.seed ?? 20270101

  const {
    workspaceId,
    machineId: primaryMachineId,
    localProjectId,
    agentConfigId,
    agentType,
    testAccount: { userId }
  } = server.readyInfo
  if (!localProjectId) throw new Error('Expected localProjectId when startDaemon=true')

  const streamAuth = async () => 'parity-cloud-streams-token'
  const metaStreamUrl = `${server.riverrunOrigin}/ds/lody/${encodeURIComponent(`${workspaceId}:meta`)}`
  const daemonInfo = await readDaemonInfo(server.dataDir)

  const primaryProject = {
    kind: 'local',
    localProjectId,
    name: 'scale-primary-repo',
    rootPath: server.projectDir
  }
  const betaProject = {
    kind: 'local',
    localProjectId: 'proj-scale-beta',
    name: 'scale-beta-repo',
    rootPath: '/tmp/synthetic-scale-beta'
  }
  const gammaProject = {
    kind: 'local',
    localProjectId: 'proj-scale-gamma',
    name: 'scale-gamma-repo',
    rootPath: '/tmp/synthetic-scale-gamma'
  }
  const allMachines = [primaryMachineId, 'm-scale-remote-2', 'm-scale-remote-3']
  const nowBaseMs = Date.UTC(2026, 11, 1, 0, 0, 0)
  const largeStartMs = nowBaseMs + (totalSessions + 10) * 60_000
  const largeLastMs = largeStartMs + (largeMessageCount - 1) * 1000

  const copyHistory = async (sessionId: string, history: Array<Record<string, unknown>>) => {
    const payload = JSON.stringify({
      type: 'session/history-write',
      machineId: primaryMachineId,
      workspaceId,
      sessionId,
      operation: 'copy_history',
      payload: { history }
    })
    const raw = await new Promise<{ status: number; body: string }>((resolveReq, rejectReq) => {
      const req = httpRequest(
        {
          socketPath: daemonInfo.controlSocketPath,
          path: '/session-control',
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(payload),
            'x-lody-local-token': daemonInfo.token,
            'x-lody-local-control': '1'
          }
        },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (c: Buffer) => chunks.push(c))
          res.on('end', () =>
            resolveReq({
              status: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString('utf8')
            })
          )
        }
      )
      req.on('error', rejectReq)
      req.write(payload)
      req.end()
    })
    const lines = raw.body.trim().split('\n').filter(Boolean)
    const last =
      lines.length > 0
        ? (JSON.parse(lines.at(-1)!) as {
            success?: boolean
            responses?: Array<{ success?: boolean }>
          })
        : null
    const ok = last?.success === true || last?.responses?.at(-1)?.success === true
    if (raw.status !== 200 || !ok) {
      throw new Error(
        `copy_history failed for ${sessionId} (status=${raw.status}): ${raw.body.slice(0, 600)}`
      )
    }
  }

  const writeMetaBatch = async (populate: (flock: InstanceType<typeof Flock>) => void) => {
    const flock = new Flock(`real-seed-${randomUUID().slice(0, 8)}`)
    const crdt = new streamsFlock.StreamsCrdt({
      streamUrl: metaStreamUrl,
      adapter: streamsFlock.createFlockAdapter(flock),
      snapshotCodec: streamsSnapshotCodec,
      auth: streamAuth
    })
    await crdt.join()
    populate(flock)
    const res = await crdt.sync()
    if (!res.ok) throw new Error(`meta batch sync failed: ${JSON.stringify(res)}`)
    await crdt.close?.()
    flock.free?.()
  }

  const writeSession = (
    flock: InstanceType<typeof Flock>,
    id: string,
    fields: Record<string, unknown>
  ) => {
    const room = `session-${id}`
    flock.set(['e', room], true)
    for (const [k, v] of Object.entries(fields)) {
      flock.set(['m', room, k], v)
    }
  }

  const rngMeta = createRng(seed)
  const roostCount = Math.floor(totalSessions / 2) // includes LARGE_SESSION_ID
  const roostOtherCount = Math.max(0, roostCount - 1)
  const loroCount = Math.max(0, totalSessions - roostCount)
  const roostSessionIds: string[] = [LARGE_SESSION_ID]
  const loroSessionIds: string[] = []
  const roundCountsBySession: Record<string, number> = {
    [LARGE_SESSION_ID]: Math.floor(largeMessageCount / 2)
  }

  const sessionSpecs: Array<{
    id: string
    idx: number
    isRoost: boolean
    roundCount: number
    isArchived: boolean
    isPinned: boolean
    isUnread: boolean
    title: string
    ts: number
    project: Record<string, unknown>
    machineId: string
  }> = []

  const buriedRoostIdx = Math.min(10, Math.max(0, roostOtherCount - 1))
  const buriedLoroIdx = Math.min(11, Math.max(0, loroCount - 1))
  const buriedRoostId = `scale-r-${String(buriedRoostIdx).padStart(4, '0')}`
  const buriedLoroId = `scale-l-${String(buriedLoroIdx).padStart(4, '0')}`

  for (let i = 0; i < roostOtherCount; i += 1) {
    const pad = String(i).padStart(4, '0')
    const id = `scale-r-${pad}`
    const roundCount = 30 + (rngMeta() % 71) // 30..=100 rounds
    const isBuried = id === buriedRoostId
    const isArchived = !isBuried && i % 10 === 0
    const isPinned = !isArchived && i > roostOtherCount - 20 && i % 5 === 0
    const isUnread = !isArchived && i % 7 === 0
    roostSessionIds.push(id)
    roundCountsBySession[id] = roundCount
    sessionSpecs.push({
      id,
      idx: i,
      isRoost: true,
      roundCount,
      isArchived,
      isPinned,
      isUnread,
      title: isBuried ? BURIED_ROOST_TITLE : `Real Roost Session ${pad}`,
      ts: nowBaseMs + i * 2 * 60_000,
      project: i % 3 === 0 ? primaryProject : i % 3 === 1 ? betaProject : gammaProject,
      machineId: allMachines[i % allMachines.length]!
    })
  }
  for (let i = 0; i < loroCount; i += 1) {
    const pad = String(i).padStart(4, '0')
    const id = `scale-l-${pad}`
    const roundCount = 30 + (rngMeta() % 71) // 30..=100 rounds
    const isBuried = id === buriedLoroId
    const isArchived = !isBuried && i % 10 === 0
    const isPinned = !isArchived && i > loroCount - 20 && i % 5 === 0
    const isUnread = !isArchived && i % 7 === 0
    loroSessionIds.push(id)
    roundCountsBySession[id] = roundCount
    sessionSpecs.push({
      id,
      idx: i,
      isRoost: false,
      roundCount,
      isArchived,
      isPinned,
      isUnread,
      title: isBuried ? BURIED_LORO_TITLE : `Real Loro Session ${pad}`,
      ts: nowBaseMs + (i * 2 + 1) * 60_000,
      project: i % 3 === 0 ? primaryProject : i % 3 === 1 ? betaProject : gammaProject,
      machineId: allMachines[i % allMachines.length]!
    })
  }

  // 1. Write all metas first so remote daemon accepts Roost copy_history immediately.
  await writeMetaBatch((flock) => {
    for (const mid of allMachines.slice(1)) {
      const room = `machine-${mid}`
      flock.set(['e', room], true)
      flock.set(['m', room, 'id'], mid)
      flock.set(['m', room, 'name'], `Synthetic Machine ${mid}`)
      flock.set(['m', room, 'userId'], userId)
    }
    writeSession(flock, LARGE_SESSION_ID, {
      id: LARGE_SESSION_ID,
      machineId: primaryMachineId,
      userId,
      cliType: 'custom',
      agentType,
      agentConfigId,
      title: 'Scale Large Roost 10k',
      titleSource: 'user',
      isArchived: false,
      isPinned: true,
      createdAt: new Date(largeStartMs).toISOString(),
      updatedAt: new Date(largeLastMs).toISOString(),
      lastMessageAt: largeLastMs,
      lastActivityAt: largeLastMs,
      lastReadAt: largeLastMs,
      status: { type: 'idle' },
      historyBackend: 'roost',
      latestUserMsgId: `scale-msg-${String(largeMessageCount - 2).padStart(5, '0')}`,
      lastHandledUserMsgId: `scale-msg-${String(largeMessageCount - 2).padStart(5, '0')}`,
      project: primaryProject
    })
  })

  for (let start = 0; start < sessionSpecs.length; start += 200) {
    const chunk = sessionSpecs.slice(start, start + 200)
    await writeMetaBatch((flock) => {
      for (const s of chunk) {
        const kindTag = s.isRoost ? 'r' : 'l'
        const pad = String(s.idx).padStart(4, '0')
        const lastUserId = `rs-${kindTag}-${pad}-u-${String(s.roundCount - 1).padStart(4, '0')}`
        writeSession(flock, s.id, {
          id: s.id,
          machineId: s.machineId,
          userId,
          cliType: 'custom',
          agentType,
          agentConfigId,
          title: s.title,
          titleSource: 'user',
          isArchived: s.isArchived,
          isPinned: s.isPinned,
          createdAt: new Date(s.ts - s.roundCount * 4_000).toISOString(),
          updatedAt: new Date(s.ts).toISOString(),
          lastMessageAt: s.ts,
          lastActivityAt: s.ts,
          lastReadAt: s.isUnread ? s.ts - 10_000 : s.ts,
          ...(s.isUnread ? { unreadMessageAt: s.ts } : {}),
          status: { type: s.isArchived ? 'archived' : 'idle' },
          historyBackend: s.isRoost ? 'roost' : 'loro',
          latestUserMsgId: lastUserId,
          lastHandledUserMsgId: lastUserId,
          project: s.project
        })
      }
    })
  }

  // 2. Seed 10k-message Roost session in batches of 500.
  let totalMessages = largeMessageCount
  let totalRounds = Math.floor(largeMessageCount / 2)
  let approxRawBytes = largeMessageCount * 350

  for (let start = 0; start < largeMessageCount; start += 500) {
    const count = Math.min(500, largeMessageCount - start)
    const batch = buildLargeRoostBatch({
      start,
      count,
      totalCount: largeMessageCount,
      userId,
      image: largeImg,
      baseMs: largeStartMs
    })
    let ok = false
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try {
        await copyHistory(LARGE_SESSION_ID, batch)
        ok = true
        break
      } catch (err) {
        if (attempt === 19) throw err
        await new Promise((r) => setTimeout(r, 300))
      }
    }
    if (!ok) throw new Error('large roost seed failed')
  }

  // 3. Seed Roost sessions via remote daemon copy_history (also populates daemon ns_*.sqlite3).
  const roostSpecs = sessionSpecs.filter((s) => s.isRoost)
  const loroSpecs = sessionSpecs.filter((s) => !s.isRoost)
  let roostDone = 0
  let loroDone = 0
  const roostNeedleMap = new Map<string, Map<number, string>>()
  const loroNeedleMap = new Map<string, Map<number, string>>()

  const roostPromise = runPool(roostSpecs, roostConcurrency, async (s) => {
    const built = buildRealSessionEntries({
      sessionId: s.id,
      sessionIdx: s.idx,
      isRoost: true,
      roundCount: s.roundCount,
      toolPayloadBytes,
      userId,
      baseMs: s.ts - s.roundCount * 4_000,
      seed
    })
    totalRounds += s.roundCount
    totalMessages += built.entries.length
    approxRawBytes += built.rawBytes
    roostNeedleMap.set(s.id, built.needleAtRound)
    // Wait briefly for daemon meta sync if needed on first batch.
    for (let attempt = 0; attempt < 15; attempt += 1) {
      try {
        await copyHistory(s.id, built.entries)
        break
      } catch (err) {
        if (attempt === 14) throw err
        await new Promise((r) => setTimeout(r, 250))
      }
    }
    roostDone += 1
    if (roostDone % 100 === 0 || roostDone === roostSpecs.length) {
      console.log(`[real-seed] roost ${roostDone}/${roostSpecs.length}`)
    }
  })

  // 4. Seed Loro sessions directly into Riverrun via StreamsCrdt.
  const loroPromise = runPool(loroSpecs, loroConcurrency, async (s) => {
    const built = buildRealSessionEntries({
      sessionId: s.id,
      sessionIdx: s.idx,
      isRoost: false,
      roundCount: s.roundCount,
      toolPayloadBytes,
      userId,
      baseMs: s.ts - s.roundCount * 4_000,
      seed
    })
    totalRounds += s.roundCount
    totalMessages += built.entries.length
    approxRawBytes += built.rawBytes
    loroNeedleMap.set(s.id, built.needleAtRound)

    const loroDoc = new LoroDoc()
    const historyList = loroDoc.getList('history')
    for (const entry of built.entries) historyList.push(entry)
    loroDoc.commit()
    const streamId = `${workspaceId}:s:${s.id}`
    const loroStreamUrl = `${server.riverrunOrigin}/ds/lody/${encodeURIComponent(streamId)}`
    const ensureResp = await fetch(loroStreamUrl, {
      method: 'PUT',
      headers: {
        'content-type': 'application/octet-stream',
        authorization: `Bearer ${await streamAuth()}`
      }
    })
    if (ensureResp.status !== 200 && ensureResp.status !== 201 && ensureResp.status !== 409) {
      throw new Error(`PUT ${loroStreamUrl} failed: ${ensureResp.status}`)
    }
    await ensureResp.arrayBuffer()
    const crdt = new streamsLoro.StreamsCrdt({
      streamUrl: loroStreamUrl,
      adapter: streamsLoro.createLoroDocAdapter(loroDoc),
      snapshotCodec: streamsSnapshotCodec,
      auth: streamAuth
    })
    await crdt.join()
    const syncRes = await crdt.sync()
    if (!syncRes.ok) throw new Error(`loro sync failed for ${s.id}: ${JSON.stringify(syncRes)}`)
    await crdt.close?.()
    loroDone += 1
    if (loroDone % 100 === 0 || loroDone === loroSpecs.length) {
      console.log(`[real-seed] loro ${loroDone}/${loroSpecs.length}`)
    }
  })

  await Promise.all([roostPromise, loroPromise])

  const pickNeedle = (map: Map<string, Map<number, string>>, id: string): string => {
    const m = map.get(id)
    if (!m) return ''
    return m.get(2) ?? [...m.values()][0] ?? ''
  }
  const roostRecentId = roostSpecs.at(-1)?.id ?? LARGE_SESSION_ID
  const roostOldId = buriedRoostId
  const loroRecentId = loroSpecs.at(-1)?.id ?? ''
  const loroOldId = buriedLoroId

  console.log(
    `[real-seed] DONE sessions=${totalSessions} (roost=${roostSessionIds.length}, loro=${loroSessionIds.length}) rounds=${totalRounds} messages=${totalMessages} approxRawMB=${Math.round(approxRawBytes / (1024 * 1024))}`
  )

  return {
    workspaceId,
    totalSessions,
    roostSessionIds,
    loroSessionIds,
    largeSessionId: LARGE_SESSION_ID,
    largeMessageCount,
    buriedRoostId,
    buriedLoroId,
    buriedRoostTitle: BURIED_ROOST_TITLE,
    buriedLoroTitle: BURIED_LORO_TITLE,
    searchNeedles: {
      roostRecentId,
      roostRecentNeedle: pickNeedle(roostNeedleMap, roostRecentId),
      roostOldId,
      roostOldNeedle: pickNeedle(roostNeedleMap, roostOldId),
      loroRecentId,
      loroRecentNeedle: pickNeedle(loroNeedleMap, loroRecentId),
      loroOldId,
      loroOldNeedle: pickNeedle(loroNeedleMap, loroOldId)
    },
    totalRounds,
    totalMessages,
    approxRawBytes,
    roundCountsBySession
  }
}

export function nsDbPathForWorkspace(dataDir: string, workspaceId: string): string {
  const hex = Buffer.from(workspaceId, 'utf8').toString('hex')
  return join(dataDir, 'loro', 'namespaces', `ns_${hex}.sqlite3`)
}
