import { randomUUID } from 'node:crypto'
import { channel } from 'node:diagnostics_channel'
import { existsSync } from 'node:fs'
import { appendFile, cp, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createServer } from 'node:net'
import { basename, dirname, join, resolve } from 'node:path'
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
  join(repoRoot, 'apps/cli-rs/target/main-desktop-cloud-scale/debug', name)
const appServerBin = process.env.LODY_APP_SERVER_BIN?.trim() || defaultTargetBin('lody-app-server')
const rustCliBin =
  process.env.LODY_PARITY_RUST_BIN?.trim() ||
  process.env.LODY_RUST_CLI_BIN?.trim() ||
  defaultTargetBin('lody')
const scriptedAcpBin =
  process.env.LODY_SCRIPTED_ACP_BIN?.trim() || join(dirname(appServerBin), 'lody-scripted-acp')

const COMPOSER_SELECTOR = '#chat-prompt, [data-keyboard-nav="composer"]'
const RUST_LOG_FILTER =
  'warn,lody_app_server::router_dispatch=debug,lody_app_server::router_helpers=debug,lody_app_server::next=debug,lody_app_server::diagnostics=debug,lody_client::desktop_workspace=debug,lody_client::roost_index_client=debug,lody_engine::session_loro::roost=debug'

const FORBIDDEN_ROOST_READ_SEND_OPS: RegExp[] = [
  /^next[A-Z]/,
  /^roost(Read|Observe|Accept|Replace|Count|Lookup|Compare|Apply|Respond|Send|Stop|Cancel)/
]

// Scale parameters (overridable via env for quick smoke checks; defaults meet the 2000 / 10k target).
const TOTAL_SESSIONS = Number(process.env.LODY_SCALE_SESSIONS || 2000)
const LARGE_MESSAGE_COUNT = Number(process.env.LODY_SCALE_MESSAGES || 10040)
const LARGE_ROOST_BATCH_SIZE = 500
const META_BATCH_SIZE = 250

const LARGE_SESSION_ID = 'scale-roost-large-10k'
const PARITY_ROOST_SESSION_ID = 'scale-parity-roost'
const PARITY_LORO_SESSION_ID = 'scale-parity-loro'
const BURIED_ROOST_TITLE = 'BuriedNeedleRoost-1990'
const BURIED_LORO_TITLE = 'BuriedNeedleLoro-1991'

// Valid 1x1 PNG (67 bytes).
const SYNTHETIC_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
)

test.setTimeout(600000)

interface TraceRecord {
  target?: unknown
  message?: unknown
  method?: unknown
  workspace_id?: unknown
  session_id?: unknown
  duration_ms?: unknown
  fields?: Record<string, unknown>
}

interface RpcCompletedEvent {
  target: string
  method: string
  op: string
  workspaceId: string
  sessionId: string
  durationMs: number | null
}

interface MemorySnapshot {
  jsHeapUsedBytes: number | null
  jsHeapTotalBytes: number | null
  rssKb: Record<string, number>
}

interface TimingEntry {
  phase: string
  durationMs: number
  detail?: Record<string, unknown>
  memory?: MemorySnapshot
}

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

function writeAtomic(filePath: string, content: string): Promise<void> {
  const tmpPath = `${filePath}.${randomUUID()}.tmp`
  return writeFile(tmpPath, content, 'utf8').then(() => rename(tmpPath, filePath))
}

function parseTraceRecords(lines: string[]): TraceRecord[] {
  const records: TraceRecord[] = []
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line) as TraceRecord
      if (parsed && typeof parsed === 'object') records.push(parsed)
    } catch {
      // Ignore partial or non-JSON log lines.
    }
  }
  return records
}

function parseRpcCompleted(lines: string[]): RpcCompletedEvent[] {
  const out: RpcCompletedEvent[] = []
  for (const record of parseTraceRecords(lines)) {
    const isCompleted =
      (record.message === 'rpc completed' &&
        record.target === 'lody_app_server::router_dispatch') ||
      (record.message === 'slow rpc completed' && record.target === 'lody_app_server::diagnostics')
    if (!isCompleted) continue
    const fields = record.fields ?? {}
    out.push({
      target: String(record.target),
      method:
        typeof record.method === 'string'
          ? record.method
          : typeof fields.method === 'string'
            ? fields.method
            : '',
      op: typeof fields.op === 'string' ? fields.op : '',
      workspaceId:
        typeof record.workspace_id === 'string'
          ? record.workspace_id
          : typeof fields.workspace_id === 'string'
            ? fields.workspace_id
            : '',
      sessionId:
        typeof record.session_id === 'string'
          ? record.session_id
          : typeof fields.session_id === 'string'
            ? fields.session_id
            : '',
      durationMs:
        typeof record.duration_ms === 'number'
          ? record.duration_ms
          : typeof fields.duration_ms === 'number'
            ? fields.duration_ms
            : null
    })
  }
  return out
}

function isForbiddenRoostFallbackOp(candidate: string): boolean {
  const trimmed = candidate.trim()
  if (!trimmed) return false
  const stripped = trimmed.includes('.') ? trimmed.slice(trimmed.indexOf('.') + 1) : trimmed
  return FORBIDDEN_ROOST_READ_SEND_OPS.some(
    (pattern) => pattern.test(trimmed) || pattern.test(stripped)
  )
}

function findForbiddenRoostFallbackRpcs(lines: string[], sessionId?: string): string[] {
  const hits: string[] = []
  for (const record of parseTraceRecords(lines)) {
    const fields = record.fields ?? {}
    const recSession =
      typeof record.session_id === 'string'
        ? record.session_id
        : typeof fields.session_id === 'string'
          ? fields.session_id
          : ''
    if (sessionId && recSession && recSession !== sessionId) continue
    for (const candidate of [record.method, fields.method, fields.op, fields.action]) {
      if (typeof candidate === 'string' && isForbiddenRoostFallbackOp(candidate)) {
        hits.push(candidate)
      }
    }
  }
  return Array.from(new Set(hits)).sort()
}

function extractHistorySeekStats(lines: string[]): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = []
  for (const record of parseTraceRecords(lines)) {
    if (record.message === 'Next history seek') {
      out.push({ ...(record.fields ?? {}) })
    }
  }
  return out
}

function extractListIndexStats(lines: string[]): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = []
  for (const record of parseTraceRecords(lines)) {
    if (typeof record.message === 'string' && /list index|Next list/i.test(record.message)) {
      out.push({ message: record.message, ...(record.fields ?? {}) })
    }
  }
  return out
}

function extractSlowRpcs(lines: string[]): RpcCompletedEvent[] {
  return parseRpcCompleted(lines).filter((e) => e.target === 'lody_app_server::diagnostics')
}

async function readDaemonTrace(dataDir: string): Promise<string[]> {
  const root = join(dataDir, 'logs')
  if (!existsSync(root)) return []
  const files = (await readdir(root)).filter((name) => /^daemon-.*\.jsonl$/.test(name)).sort()
  const contents = await Promise.all(files.map((name) => readFile(join(root, name), 'utf8')))
  return contents.join('').split('\n').filter(Boolean)
}

async function readProcRssKb(pid: number): Promise<number | null> {
  try {
    const raw = await readFile(`/proc/${pid}/status`, 'utf8')
    const match = raw.match(/^VmRSS:\s+(\d+)\s+kB$/m)
    return match ? Number(match[1]) : null
  } catch {
    return null
  }
}

async function captureMemory(
  page: Page | undefined,
  app: ElectronApplication | undefined,
  daemonPid: number | undefined
): Promise<MemorySnapshot> {
  const rssKb: Record<string, number> = {}
  const electronPid = app?.process()?.pid
  if (electronPid) {
    const v = await readProcRssKb(electronPid)
    if (v !== null) rssKb.electronMain = v
  }
  if (daemonPid) {
    const v = await readProcRssKb(daemonPid)
    if (v !== null) rssKb.remoteDaemon = v
  }
  let jsHeapUsedBytes: number | null = null
  let jsHeapTotalBytes: number | null = null
  if (page) {
    const mem = await page
      .evaluate(() => {
        const pm = (
          performance as unknown as {
            memory?: { usedJSHeapSize: number; totalJSHeapSize: number }
          }
        ).memory
        return pm ? { used: pm.usedJSHeapSize, total: pm.totalJSHeapSize } : null
      })
      .catch(() => null)
    if (mem) {
      jsHeapUsedBytes = mem.used
      jsHeapTotalBytes = mem.total
    }
  }
  return { jsHeapUsedBytes, jsHeapTotalBytes, rssKb }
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

function routePath(page: Page): string {
  return new URL(page.url()).hash.slice(1).split('?')[0] ?? ''
}

interface UploadedImageMeta {
  imageId: string
  mimeType: string
  fileName: string
  sizeBytes: number
  uploadedAt: number
}

async function uploadSyntheticImage(
  baseUrl: string,
  token: string,
  workspaceId: string,
  sessionId: string,
  fileName: string
): Promise<UploadedImageMeta> {
  const res = await fetch(
    `${baseUrl}/api/workspaces/${encodeURIComponent(workspaceId)}/session-images/upload`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'x-session-id': sessionId,
        'x-file-name': fileName,
        'x-file-mime-type': 'image/png'
      },
      body: SYNTHETIC_PNG_BYTES
    }
  )
  if (!res.ok) {
    throw new Error(`image upload failed (${res.status}): ${await res.text()}`)
  }
  const body = (await res.json()) as { image: UploadedImageMeta }
  return body.image
}

function buildParityEntries(args: {
  userId: string
  image: UploadedImageMeta
  baseMs: number
}): Array<Record<string, unknown>> {
  const { userId, image, baseMs } = args
  const iso = (offsetSec: number) => new Date(baseMs + offsetSec * 1000).toISOString()
  const u1Id = 'parity-user-1'
  const a1Id = 'parity-assistant-1'
  const u2Id = 'parity-user-2'
  const a2Id = 'parity-assistant-2'
  return [
    {
      id: u1Id,
      role: 'user',
      userId,
      author: { v: 1, kind: 'human', userId, name: 'Ada Lovelace' },
      timestamp: iso(0),
      status: 'handled',
      finished: true,
      fileDiff: [],
      inputConfig: {
        prompt: 'Inspect parser.ts and run tests with the screenshot.',
        inputBlocks: [
          { type: 'text', text: 'Inspect parser.ts and run tests with the screenshot.' },
          {
            type: 'image',
            imageId: image.imageId,
            transport: 'r2',
            mimeType: 'image/png',
            fileName: image.fileName,
            sizeBytes: image.sizeBytes
          }
        ]
      },
      items: [
        { type: 'text', text: 'Inspect parser.ts and run tests with the screenshot.' },
        {
          type: 'image',
          imageId: image.imageId,
          transport: 'r2',
          mimeType: 'image/png',
          fileName: image.fileName,
          sizeBytes: image.sizeBytes
        }
      ]
    },
    {
      id: a1Id,
      role: 'assistant',
      userTurnId: u1Id,
      timestamp: iso(1),
      finished: true,
      status: 'handled',
      modelInfo: { modelId: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5' },
      tokenUsage: {
        inputTokens: 1234,
        outputTokens: 567,
        cacheReadInputTokens: 890,
        cacheCreationInputTokens: 12,
        reasoningOutputTokens: 34
      },
      fileDiff: [{ filePath: 'src/parser.ts', add: 14, del: 3 }],
      items: [
        { type: 'thought', text: 'Checking edge cases in lexer before editing.' },
        { type: 'text', text: 'I found the parsing bug and ran verification.' },
        {
          type: 'tool_call',
          toolCallId: 'tc-parity-edit-1',
          title: 'Edit src/parser.ts',
          kind: 'edit',
          status: 'completed',
          rawInput: { file: 'src/parser.ts', line: 42 },
          rawOutput: { ok: true, patchedLines: 14 },
          content: [
            { type: 'text', text: 'Patched parser token boundary handling.' },
            {
              type: 'diff',
              path: 'src/parser.ts',
              oldText: 'const limit = 10;\n',
              newText: 'const limit = 24;\n'
            }
          ],
          locations: [{ path: 'src/parser.ts', line: 42 }]
        },
        {
          type: 'tool_call',
          toolCallId: 'tc-parity-perm-1',
          title: 'Run pnpm test',
          kind: 'execute',
          status: 'completed',
          rawInput: { command: 'pnpm test' },
          rawOutput: { exitCode: 0, summary: '42 passed' },
          permissionRequest: {
            requestId: 'perm-parity-1',
            options: [
              { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
              { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' }
            ],
            outcome: { outcome: 'selected', optionId: 'allow_once' }
          }
        },
        {
          type: 'tool_call',
          toolCallId: 'tc-parity-perm-pending',
          title: 'Run pnpm deploy',
          kind: 'execute',
          status: 'pending',
          rawInput: { command: 'pnpm deploy --dry-run' },
          permissionRequest: {
            requestId: 'perm-parity-pending-1',
            options: [
              { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
              { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' }
            ]
          }
        },
        {
          type: 'subagent_task',
          taskId: 'subtask-parity-1',
          sessionId: 'child-subagent-session-1',
          status: 'completed',
          title: 'Audit edge cases',
          subagentType: 'research',
          description: 'Verify Unicode handling across token boundaries',
          summary: 'No regressions detected in 18 edge cases.',
          usage: { inputTokens: 321, outputTokens: 111 }
        },
        {
          type: 'image',
          imageId: image.imageId,
          transport: 'r2',
          mimeType: 'image/png',
          fileName: image.fileName,
          sizeBytes: image.sizeBytes
        }
      ]
    },
    {
      id: u2Id,
      role: 'user',
      userId,
      author: {
        v: 1,
        kind: 'agent',
        sessionId: 'parent-session-99',
        turnId: 'parent-turn-7',
        name: 'Reviewer Bot'
      },
      timestamp: iso(5),
      status: 'handled',
      finished: true,
      fileDiff: [],
      inputConfig: { prompt: 'Follow-up automated review note.' },
      items: [{ type: 'text', text: 'Follow-up automated review note.' }]
    },
    {
      id: a2Id,
      role: 'assistant',
      userTurnId: u2Id,
      timestamp: iso(6),
      finished: true,
      status: 'handled',
      modelInfo: { modelId: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5' },
      tokenUsage: {
        inputTokens: 400,
        outputTokens: 150
      },
      fileDiff: [],
      items: [{ type: 'text', text: 'Acknowledged the automated review note.' }]
    }
  ]
}

function buildLargeRoostBatch(args: {
  start: number
  count: number
  userId: string
  image: UploadedImageMeta
  baseMs: number
}): Array<Record<string, unknown>> {
  const { start, count, userId, image, baseMs } = args
  const out: Array<Record<string, unknown>> = []
  for (let offset = 0; offset < count; offset += 1) {
    const i = start + offset
    const pad = String(i).padStart(5, '0')
    const id = `scale-msg-${pad}`
    const timestamp = new Date(baseMs + i * 1000).toISOString()
    if (i % 2 === 0) {
      const hasImage = i % 500 === 0 || i === LARGE_MESSAGE_COUNT - 2
      const text = `Scale user turn #${pad} synthetic prompt`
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
      const text = `Scale assistant reply #${pad} synthetic response`
      const items: Array<Record<string, unknown>> = [{ type: 'text', text }]
      if (i % 50 === 1) {
        items.push({
          type: 'tool_call',
          toolCallId: `tc-scale-${pad}`,
          title: `Read file-${pad}.ts`,
          kind: 'read',
          status: 'completed',
          rawInput: { path: `src/mod_${pad}.ts` },
          rawOutput: { lines: 120 },
          content: [{ type: 'text', text: `Loaded src/mod_${pad}.ts` }],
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

async function extractParitySnapshot(page: Page): Promise<Record<string, unknown>> {
  return page.evaluate(() => {
    const viewport = document.querySelector('[data-conversation-scroll-engine]')
    const text = viewport?.textContent ?? ''
    const imgs = Array.from(viewport?.querySelectorAll('img') ?? []).map((img) => ({
      complete: img.complete,
      naturalWidth: img.naturalWidth,
      naturalHeight: img.naturalHeight,
      alt: img.alt
    }))
    const hasNeedle = (needle: string) => text.includes(needle)
    return {
      textLength: text.length,
      textPreview: text.slice(0, 1500),
      imageCount: imgs.length,
      loadedImageCount: imgs.filter((i) => i.complete && i.naturalWidth > 0).length,
      imgs,
      markers: {
        userPrompt: hasNeedle('Inspect parser.ts and run tests with the screenshot.'),
        assistantText: hasNeedle('I found the parsing bug and ran verification.'),
        thought: hasNeedle('Checking edge cases in lexer before editing.'),
        toolCallEditTitle: hasNeedle('Edit src/parser.ts'),
        toolCallEditRawInput: hasNeedle('line') && hasNeedle('42'),
        toolCallEditDiff: hasNeedle('const limit = 10') && hasNeedle('const limit = 24'),
        toolCallEditOutput: hasNeedle('Patched parser token boundary handling.'),
        permissionApprovedTitle: hasNeedle('Run pnpm test'),
        permissionApprovedCommand: hasNeedle('pnpm test'),
        permissionApprovedSummary: hasNeedle('42 passed'),
        permissionApprovedOutcome: hasNeedle('Allow once') || hasNeedle('Permission Approved'),
        permissionPendingTitle: hasNeedle('Run pnpm deploy'),
        permissionPendingCommand: hasNeedle('pnpm deploy --dry-run'),
        permissionPendingStatus:
          hasNeedle('Waiting for your answer') || hasNeedle('Waiting for the author'),
        subtaskTitle: hasNeedle('Audit edge cases'),
        subtaskSummary: hasNeedle('No regressions detected in 18 edge cases.'),
        fileDiffCard: hasNeedle('parser.ts') && hasNeedle('+14') && hasNeedle('-3'),
        tokenInput1234: hasNeedle('1,234') || hasNeedle('1234') || hasNeedle('1.2k'),
        tokenOutput567: hasNeedle('567'),
        humanAuthorAda: hasNeedle('Ada Lovelace'),
        agentAuthorReviewerBot: hasNeedle('Reviewer Bot'),
        modelName: hasNeedle('Claude Sonnet 4.5') || hasNeedle('sonnet'),
        followUpText: hasNeedle('Follow-up automated review note.'),
        followUpReply: hasNeedle('Acknowledged the automated review note.')
      }
    }
  })
}

async function navigateToSession(page: Page, workspaceSlug: string, sessionId: string) {
  await page.evaluate(
    (path) =>
      (
        window as unknown as {
          __LODY_E2E_BRIDGE__: { navigate: (p: string) => unknown }
        }
      ).__LODY_E2E_BRIDGE__.navigate(path),
    `/${workspaceSlug}/sessions/${sessionId}`
  )
  await expect(page).toHaveURL(new RegExp(`#/[^/]+/sessions/${sessionId}(?:\\?.*)?$`, 'u'), {
    timeout: 45000
  })
  await expect(page.locator(`[data-window-session-stream-ready="${sessionId}"]`)).toBeVisible({
    timeout: 60000
  })
}

test('main desktop cloud scale: 2000 sessions, 10k-message Roost, live stream, and Roost-vs-Loro parity', async () => {
  await import('../scripts/node-test-ts-resolve.mjs')
  const { startMobileSelfhostServer } =
    await import('../../cli-rs/parity-e2e/mobile-selfhost-server.mts')
  const { createIsolatedE2eeSandbox, readDaemonInfo } =
    await import('../../cli-rs/parity-e2e/e2ee-e2e-lib.mts')
  const { Flock, LoroDoc, localIpc } = await import('../../cli-rs/parity-e2e/harness.mts')
  const { streamsSnapshotCodec } =
    await import('../../../packages/shared/src/streams-snapshot-codec.ts')
  const streamsFlock = await import('../../cli/node_modules/@loro-dev/streams-crdt/dist/flock.js')
  const streamsLoro = await import('../../cli/node_modules/@loro-dev/streams-crdt/dist/loro.js')

  const timings: TimingEntry[] = []
  const pageErrors: string[] = []
  const reactErrors: string[] = []
  const canonicalBusyErrors: string[] = []
  let failed = false
  let app: ElectronApplication | undefined
  let page: Page | undefined

  const server = await startMobileSelfhostServer({
    port: 0,
    httpOnly: true,
    publicUrl: '',
    startDaemon: true,
    enableDaemonStreamsWs: true,
    seedE2ee: false,
    rustBin: rustCliBin,
    scriptedAcpBin
  })
  const {
    convexUrl: url,
    workspaceId,
    workspaceSlug,
    machineId: primaryMachineId,
    localProjectId,
    agentConfigId,
    agentType,
    daemonPid,
    testAccount: { email, password, userId }
  } = server.readyInfo
  if (!localProjectId) {
    throw new Error('Expected localProjectId when startDaemon=true')
  }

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
  box.own(async () => requests.unsubscribe(observe))

  const record = async (phase: string, startedAt: number, detail?: Record<string, unknown>) => {
    const entry: TimingEntry = {
      phase,
      durationMs: Math.round(performance.now() - startedAt),
      ...(detail ? { detail } : {}),
      memory: await captureMemory(page, app, daemonPid)
    }
    timings.push(entry)
    console.log(`[scale] ${phase}: ${entry.durationMs}ms`, JSON.stringify(entry))
  }

  try {
    // --- 1. Seed synthetic workspace (2000 sessions + 10k Roost + parity Roost/Loro) ---
    const seedStart = performance.now()
    const streamAuth = async () => 'parity-cloud-streams-token'
    const metaStreamUrl = `${server.riverrunOrigin}/ds/lody/${encodeURIComponent(`${workspaceId}:meta`)}`

    const primaryProject = {
      kind: 'local',
      localProjectId,
      name: basename(server.projectDir),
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
    const extraMachines = ['m-scale-remote-2', 'm-scale-remote-3']
    const allMachines = [primaryMachineId, ...extraMachines]
    const nowBaseMs = Date.UTC(2026, 11, 1, 0, 0, 0)

    // Upload real PNGs per session so Chromium renders them with naturalWidth > 0.
    const [largeImg, parityRoostImg, parityLoroImg] = await Promise.all([
      uploadSyntheticImage(url, server.cliToken, workspaceId, LARGE_SESSION_ID, 'large.png'),
      uploadSyntheticImage(
        url,
        server.cliToken,
        workspaceId,
        PARITY_ROOST_SESSION_ID,
        'parity.png'
      ),
      uploadSyntheticImage(url, server.cliToken, workspaceId, PARITY_LORO_SESSION_ID, 'parity.png')
    ])

    // Seed remote daemon's Roost sessions via copy_history (real Roost Streams rooms).
    const { request: httpRequest } = await import('node:http')
    const daemonInfo = await readDaemonInfo(server.dataDir)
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
          `copy_history failed for ${sessionId} (status=${raw.status}): ${raw.body.slice(0, 800)}`
        )
      }
    }

    const writeMetaBatch = async (populate: (flock: InstanceType<typeof Flock>) => void) => {
      const flock = new Flock(`scale-seed-${randomUUID().slice(0, 8)}`)
      const crdt = new streamsFlock.StreamsCrdt({
        streamUrl: metaStreamUrl,
        adapter: streamsFlock.createFlockAdapter(flock),
        snapshotCodec: streamsSnapshotCodec,
        auth: streamAuth
      })
      await crdt.join()
      populate(flock)
      const res = await crdt.sync()
      expect(res.ok, `meta batch sync failed: ${JSON.stringify(res)}`).toBe(true)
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

    // Write the 3 headline session metas FIRST so the remote daemon recognizes them as Roost/Loro.
    const parityBaseMs = nowBaseMs + TOTAL_SESSIONS * 60_000
    const largeStartMs = nowBaseMs + (TOTAL_SESSIONS + 10) * 60_000
    const largeLastMs = largeStartMs + (LARGE_MESSAGE_COUNT - 1) * 1000
    await writeMetaBatch((flock) => {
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
        latestUserMsgId: `scale-msg-${String(LARGE_MESSAGE_COUNT - 2).padStart(5, '0')}`,
        lastHandledUserMsgId: `scale-msg-${String(LARGE_MESSAGE_COUNT - 2).padStart(5, '0')}`,
        project: primaryProject
      })
      writeSession(flock, PARITY_ROOST_SESSION_ID, {
        id: PARITY_ROOST_SESSION_ID,
        machineId: primaryMachineId,
        userId,
        cliType: 'custom',
        agentType,
        agentConfigId,
        title: 'Parity Roost Session',
        titleSource: 'user',
        isArchived: false,
        isPinned: true,
        createdAt: new Date(parityBaseMs).toISOString(),
        updatedAt: new Date(parityBaseMs + 6000).toISOString(),
        lastMessageAt: parityBaseMs + 6000,
        lastActivityAt: parityBaseMs + 6000,
        lastReadAt: parityBaseMs + 6000,
        status: { type: 'idle' },
        historyBackend: 'roost',
        latestUserMsgId: 'parity-user-2',
        lastHandledUserMsgId: 'parity-user-2',
        project: primaryProject
      })
      writeSession(flock, PARITY_LORO_SESSION_ID, {
        id: PARITY_LORO_SESSION_ID,
        machineId: primaryMachineId,
        userId,
        cliType: 'custom',
        agentType,
        agentConfigId,
        title: 'Parity Loro Session',
        titleSource: 'user',
        isArchived: false,
        isPinned: true,
        createdAt: new Date(parityBaseMs - 30_000).toISOString(),
        updatedAt: new Date(parityBaseMs - 24_000).toISOString(),
        lastMessageAt: parityBaseMs - 24_000,
        lastActivityAt: parityBaseMs - 24_000,
        lastReadAt: parityBaseMs - 24_000,
        status: { type: 'idle' },
        historyBackend: 'loro',
        latestUserMsgId: 'parity-user-2',
        lastHandledUserMsgId: 'parity-user-2',
        project: primaryProject
      })
    })

    // Write parity Roost session (poll briefly until the daemon observes the meta).
    const parityRoostEntries = buildParityEntries({
      userId,
      image: parityRoostImg,
      baseMs: parityBaseMs
    })
    await expect
      .poll(
        async () => {
          try {
            await copyHistory(PARITY_ROOST_SESSION_ID, parityRoostEntries)
            return 'ok'
          } catch (err) {
            return err instanceof Error ? err.message : String(err)
          }
        },
        { timeout: 30000, intervals: [250, 500, 1000] }
      )
      .toBe('ok')

    // Write parity legacy Loro session directly into :s: stream.
    const parityLoroEntries = buildParityEntries({
      userId,
      image: parityLoroImg,
      baseMs: parityBaseMs - 30_000
    })
    {
      const loroDoc = new LoroDoc()
      const historyList = loroDoc.getList('history')
      for (const entry of parityLoroEntries) {
        historyList.push(entry)
      }
      loroDoc.commit()
      const streamId = `${workspaceId}:s:${PARITY_LORO_SESSION_ID}`
      const loroStreamUrl = `${server.riverrunOrigin}/ds/lody/${encodeURIComponent(streamId)}`
      const ensureResp = await fetch(loroStreamUrl, {
        method: 'PUT',
        headers: {
          'content-type': 'application/octet-stream',
          authorization: `Bearer ${await streamAuth()}`
        }
      })
      expect(
        ensureResp.status === 200 || ensureResp.status === 201 || ensureResp.status === 409,
        `PUT ${loroStreamUrl} failed: ${ensureResp.status}`
      ).toBe(true)
      await ensureResp.arrayBuffer()
      const crdt = new streamsLoro.StreamsCrdt({
        streamUrl: loroStreamUrl,
        adapter: streamsLoro.createLoroDocAdapter(loroDoc),
        snapshotCodec: streamsSnapshotCodec,
        auth: streamAuth
      })
      await crdt.join()
      const syncRes = await crdt.sync()
      expect(syncRes.ok, `parity loro sync failed: ${JSON.stringify(syncRes)}`).toBe(true)
      await crdt.close?.()
    }

    // Write 10k+ message Roost session in batches of 500.
    for (let start = 0; start < LARGE_MESSAGE_COUNT; start += LARGE_ROOST_BATCH_SIZE) {
      const count = Math.min(LARGE_ROOST_BATCH_SIZE, LARGE_MESSAGE_COUNT - start)
      const batch = buildLargeRoostBatch({
        start,
        count,
        userId,
        image: largeImg,
        baseMs: largeStartMs
      })
      await copyHistory(LARGE_SESSION_ID, batch)
    }

    // Seed remaining sessions + 2 extra machines in :meta Flock.

    await writeMetaBatch((flock) => {
      for (const mid of extraMachines) {
        const room = `machine-${mid}`
        flock.set(['e', room], true)
        flock.set(['m', room, 'id'], mid)
        flock.set(['m', room, 'name'], `Synthetic Machine ${mid}`)
        flock.set(['m', room, 'userId'], userId)
      }
    })

    const extraCount = TOTAL_SESSIONS - 3
    for (let start = 0; start < extraCount; start += META_BATCH_SIZE) {
      const end = Math.min(extraCount, start + META_BATCH_SIZE)
      await writeMetaBatch((flock) => {
        for (let i = start; i < end; i += 1) {
          const pad = String(i).padStart(4, '0')
          const sid = `scale-s-${pad}`
          const isRoost = i % 2 === 0
          const isBuriedRoost = i === 10
          const isBuriedLoro = i === 11
          const isArchived = !isBuriedRoost && !isBuriedLoro && i % 10 === 0
          const isPinned = !isArchived && i > extraCount - 40 && i % 5 === 0
          const isUnread = !isArchived && i % 7 === 0
          const ts = nowBaseMs + i * 60_000
          const project = i % 3 === 0 ? primaryProject : i % 3 === 1 ? betaProject : gammaProject
          writeSession(flock, sid, {
            id: sid,
            machineId: allMachines[i % allMachines.length]!,
            userId,
            cliType: 'custom',
            agentType,
            agentConfigId,
            title: isBuriedRoost
              ? BURIED_ROOST_TITLE
              : isBuriedLoro
                ? BURIED_LORO_TITLE
                : `Scale ${isRoost ? 'Roost' : 'Loro'} Session ${pad}`,
            titleSource: 'user',
            isArchived,
            isPinned,
            createdAt: new Date(ts - 15_000).toISOString(),
            updatedAt: new Date(ts).toISOString(),
            lastMessageAt: ts,
            lastActivityAt: ts,
            lastReadAt: isUnread ? ts - 10_000 : ts,
            ...(isUnread ? { unreadMessageAt: ts } : {}),
            status: { type: isArchived ? 'archived' : 'idle' },
            historyBackend: isRoost ? 'roost' : 'loro',
            latestUserMsgId: 'seed-u-0',
            lastHandledUserMsgId: 'seed-u-0',
            project
          })
        }
      })
    }

    await record('seed', seedStart, {
      sessions: TOTAL_SESSIONS,
      largeMessages: LARGE_MESSAGE_COUNT,
      machines: allMachines.length
    })

    // --- 2. Cold start real main.tsx Desktop ---
    const coldStart = performance.now()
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
        '--enable-precise-memory-info',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1'
      ],
      timeout: 90000
    })
    const electronCtx = app.context()
    electronCtx.on('weberror', (err) => pageErrors.push(err.error().message))
    electronCtx.on('console', (msg) => {
      const text = msg.text()
      if (
        msg.type() === 'error' &&
        /react error|react-dom|react\.dev\/errors|error occurred in the </i.test(text)
      ) {
        reactErrors.push(text)
      }
      if (msg.type() === 'error' && /CanonicalClientError:\s*busy/i.test(text)) {
        canonicalBusyErrors.push(text)
      }
      void appendFile(consoleLogPath, `[${msg.type()}] ${text}\n`)
    })
    page = await app.firstWindow({ timeout: 60000 })
    await page.waitForFunction(() => !!Reflect.get(window, 'ipc'), undefined, { timeout: 30000 })
    await expect
      .poll(
        () =>
          page!.evaluate(() =>
            (
              window as unknown as {
                ipc: { invoke: (c: string, ...a: unknown[]) => Promise<unknown> }
              }
            ).ipc.invoke('app.getAppServerBridgeStatus')
          ),
        { timeout: 30000 }
      )
      .toMatchObject({ active: true, bridgeReady: true, ownership: 'spawned' })

    await page.evaluate(
      ({ email, password }) =>
        (
          window as unknown as {
            ipc: { invoke: (c: string, ...a: unknown[]) => Promise<unknown> }
          }
        ).ipc.invoke('auth.signInWithDevEmailPassword', { email, password, rememberMe: true }),
      { email, password }
    )
    await page.evaluate(
      (wsId) =>
        (
          window as unknown as {
            ipc: { invoke: (c: string, ...a: unknown[]) => Promise<unknown> }
          }
        ).ipc.invoke('auth.setActive', { organizationId: wsId }),
      workspaceId
    )
    await page.evaluate(() => {
      localStorage.setItem('lody-language', JSON.stringify('en'))
      localStorage.setItem('lody-developer-mode-enabled', 'true')
      localStorage.setItem('lody-roost-history-enabled', 'true')
    })
    await page.reload()
    await page.waitForFunction(
      () =>
        (
          window as unknown as {
            __LODY_E2E_BRIDGE__?: { getState: () => { runtimeReady?: boolean } }
          }
        ).__LODY_E2E_BRIDGE__?.getState().runtimeReady,
      undefined,
      { timeout: 90000 }
    )
    await page.evaluate(
      (path) =>
        (
          window as unknown as {
            __LODY_E2E_BRIDGE__: { navigate: (p: string) => unknown }
          }
        ).__LODY_E2E_BRIDGE__.navigate(path),
      `/${workspaceSlug}/chat`
    )
    await expect(page.locator(COMPOSER_SELECTOR).first()).toBeEditable({ timeout: 60000 })
    await record('cold_start', coldStart)

    // --- 3. Sidebar open & initial window ---
    const sidebarStart = performance.now()
    await expect(page.getByText('Scale Roost Session', { exact: false }).first()).toBeVisible({
      timeout: 45000
    })
    const initialDomSessions = await page.getByText(/^Scale (Roost|Loro) Session \d+$/).count()
    const initialShowMoreButtons = await page.getByRole('button', { name: /show more/i }).count()
    await record('sidebar_open', sidebarStart, { initialDomSessions, initialShowMoreButtons })

    // --- 4. Scroll sidebar / expand "Show more" to load more sessions ---
    const scrollStart = performance.now()
    const beforeRows = await page.getByText(/^Scale (Roost|Loro) Session \d+$/).count()
    const showMoreBtn = page.getByRole('button', { name: /show more/i }).first()
    let clickedShowMore = 0
    for (let i = 0; i < 4; i += 1) {
      if (await showMoreBtn.isVisible().catch(() => false)) {
        await showMoreBtn.click({ timeout: 5000 }).catch(() => undefined)
        clickedShowMore += 1
        await page.waitForTimeout(300)
      }
    }
    const afterRows = await page.getByText(/^Scale (Roost|Loro) Session \d+$/).count()
    await record('sidebar_scroll', scrollStart, { beforeRows, afterRows, clickedShowMore })

    // --- 5. Search buried sessions (Roost & legacy Loro) ---
    const searchStart = performance.now()
    const searchResults: Record<string, unknown> = {}
    const searchTrigger = page
      .getByRole('button', { name: /^Search$/i })
      .or(page.getByText('Search', { exact: true }))
      .first()
    if (await searchTrigger.isVisible().catch(() => false)) {
      await searchTrigger.click()
      const searchInput = page
        .locator(
          'input[placeholder*="Search" i], input[aria-label*="Search" i], [role="dialog"] input, input[type="search"]'
        )
        .first()
      if (await searchInput.isVisible({ timeout: 5000 }).catch(() => false)) {
        await searchInput.fill(BURIED_ROOST_TITLE)
        searchResults.buriedRoostVisible = await page
          .getByText(BURIED_ROOST_TITLE, { exact: false })
          .first()
          .isVisible({ timeout: 15000 })
          .catch(() => false)
        await searchInput.fill(BURIED_LORO_TITLE)
        searchResults.buriedLoroVisible = await page
          .getByText(BURIED_LORO_TITLE, { exact: false })
          .first()
          .isVisible({ timeout: 15000 })
          .catch(() => false)
        await page.keyboard.press('Escape')
      } else {
        searchResults.searchInputFound = false
      }
    } else {
      searchResults.searchTriggerFound = false
    }
    await record('sidebar_search', searchStart, searchResults)

    // --- 6. Open the 10k-message Roost session ---
    const traceBeforeOpen = (await readDaemonTrace(dataDir)).length
    const openStart = performance.now()
    await navigateToSession(page, workspaceSlug, LARGE_SESSION_ID)
    const viewport = page.locator('[data-conversation-scroll-engine]')
    const lastTurnNeedle = `Scale assistant reply #${String(LARGE_MESSAGE_COUNT - 1).padStart(5, '0')}`
    await expect(viewport.getByText(lastTurnNeedle, { exact: false }).first()).toBeVisible({
      timeout: 60000
    })
    const openTrace = (await readDaemonTrace(dataDir)).slice(traceBeforeOpen)
    const openSeekStats = extractHistorySeekStats(openTrace)
    const openForbidden = findForbiddenRoostFallbackRpcs(openTrace, LARGE_SESSION_ID)
    await record('open_large_roost', openStart, {
      lastTurnNeedle,
      seekStats: openSeekStats,
      slowRpcs: extractSlowRpcs(openTrace),
      forbiddenFallbacks: openForbidden
    })
    expect(openForbidden).toEqual([])

    // --- 7. Paginate upward through older history ---
    const traceBeforePage = (await readDaemonTrace(dataDir)).length
    const pageStart = performance.now()
    const pageBefore = await page.evaluate(() => {
      const el = document.querySelector('[data-conversation-scroll-engine]') as HTMLElement | null
      return el
        ? { scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight }
        : null
    })
    const vpBox = await viewport.boundingBox()
    if (vpBox) {
      await page.mouse.move(vpBox.x + vpBox.width / 2, vpBox.y + vpBox.height / 2)
      for (let i = 0; i < 12; i += 1) {
        await page.mouse.wheel(0, -1600)
        await page.waitForTimeout(250)
      }
    }
    const pageResult = await page.evaluate(() => {
      const el = document.querySelector('[data-conversation-scroll-engine]') as HTMLElement | null
      if (!el) return { found: false, seenIndices: [] as number[] }
      const seen = new Set<number>()
      const text = el.textContent ?? ''
      for (const m of text.matchAll(/#(\d{5})\b/g)) {
        seen.add(Number(m[1]))
      }
      const sorted = [...seen].sort((a, b) => a - b)
      return {
        found: true,
        scrollTop: el.scrollTop,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        minIdx: sorted[0] ?? null,
        maxIdx: sorted.at(-1) ?? null,
        uniqueCount: sorted.length
      }
    })
    const pageTrace = (await readDaemonTrace(dataDir)).slice(traceBeforePage)
    const pageSeekStats = extractHistorySeekStats(pageTrace)
    await record('paginate_large_roost', pageStart, {
      pageBefore,
      ...pageResult,
      seekStats: pageSeekStats
    })

    // --- 8. Send a live message in the 10k-message Roost session and verify streaming reply ---
    const holdBarrier = join(tmpRoot, `scale-stream-hold-${randomUUID()}`)
    const streamToken = `scale-stream-${randomUUID()}`
    const releaseToken = `scale-release-${randomUUID()}`
    const traceBeforeSend = (await readDaemonTrace(dataDir)).length
    const sendStart = performance.now()
    const composer = page.locator(COMPOSER_SELECTOR).first()
    const sendButton = page.getByTestId('composer-send')
    const stopButton = page.getByTestId('composer-stop')
    let sendError: string | null = null
    let optimisticVisibleMs: number | null = null
    let holdEnteredMs: number | null = null
    let sendViewportTail = ''
    let acpEventsAfterSend: unknown[] = []
    let remoteDaemonLogTail: string[] = []
    const acpBeforeSend = (await readFile(server.acpEventLogPath, 'utf8').catch(() => ''))
      .split('\n')
      .filter(Boolean).length
    try {
      await composer.fill(`[MARK:${streamToken}] [SCRIPTED:HOLD:${holdBarrier}]`)
      await expect(sendButton).toBeEnabled({ timeout: 20000 })
      const clickAt = performance.now()
      await sendButton.click()
      await expect(
        viewport.getByText(`[MARK:${streamToken}]`, { exact: false }).first()
      ).toBeVisible({
        timeout: 15000
      })
      optimisticVisibleMs = Math.round(performance.now() - clickAt)

      await expect
        .poll(() => existsSync(join(holdBarrier, 'entered')), { timeout: 45000 })
        .toBe(true)
      holdEnteredMs = Math.round(performance.now() - clickAt)
      await expect(stopButton).toBeVisible({ timeout: 20000 })
      await expect(viewport.getByText('Hold started.', { exact: false }).first()).toBeVisible({
        timeout: 30000
      })
      await expect(
        viewport.getByText(`Hold released: ${releaseToken}`, { exact: false })
      ).toHaveCount(0)
      await writeAtomic(join(holdBarrier, 'release'), releaseToken)
      await expect(
        viewport.getByText(`Hold released: ${releaseToken}`, { exact: false }).first()
      ).toBeVisible({ timeout: 45000 })
      await expect(stopButton).toBeHidden({ timeout: 30000 })
    } catch (err) {
      sendError = err instanceof Error ? err.message : String(err)
      sendViewportTail = await viewport
        .textContent()
        .then((t) => (t ?? '').slice(-400))
        .catch(() => '')
      acpEventsAfterSend = (await readFile(server.acpEventLogPath, 'utf8').catch(() => ''))
        .split('\n')
        .filter(Boolean)
        .slice(acpBeforeSend)
        .map((line) => {
          try {
            return JSON.parse(line)
          } catch {
            return line
          }
        })
      const rLogDir = join(server.dataDir, 'logs')
      if (existsSync(rLogDir)) {
        const files = (await readdir(rLogDir)).sort()
        const latest = files.at(-1)
        if (latest) {
          remoteDaemonLogTail = (await readFile(join(rLogDir, latest), 'utf8').catch(() => ''))
            .split('\n')
            .filter(Boolean)
            .slice(-40)
        }
      }
    }
    const sendTrace = (await readDaemonTrace(dataDir)).slice(traceBeforeSend)
    const sendForbidden = findForbiddenRoostFallbackRpcs(sendTrace, LARGE_SESSION_ID)
    const sendPortErrors = parseTraceRecords(sendTrace)
      .filter((r) => r.message === 'Next local storage operation failed')
      .map((r) => r.fields ?? {})
    await record('send_and_stream_large_roost', sendStart, {
      ok: sendError === null,
      optimisticVisibleMs,
      holdEnteredMs,
      ...(sendError
        ? { sendError, sendViewportTail, acpEventsAfterSend, remoteDaemonLogTail }
        : {}),
      portErrors: sendPortErrors,
      slowRpcs: extractSlowRpcs(sendTrace),
      methods: Array.from(new Set(parseRpcCompleted(sendTrace).map((e) => e.method))).sort(),
      forbiddenFallbacks: sendForbidden
    })
    expect(sendForbidden).toEqual([])

    // --- 9. Content parity comparison: Roost (canonical) vs Loro (legacy) ---
    const clickIfCollapsed = async (
      locator: ReturnType<Page['locator']>,
      p: Page,
      waitMs = 250
    ) => {
      const count = await locator.count().catch(() => 0)
      for (let i = 0; i < count; i += 1) {
        const el = locator.nth(i)
        if (!(await el.isVisible().catch(() => false))) continue
        const expanded = await el
          .evaluate((node) => {
            const btn = node.closest('button, [aria-expanded]')
            return btn?.getAttribute('aria-expanded') ?? null
          })
          .catch(() => null)
        if (expanded === 'true') continue
        await el.click({ force: true }).catch(() => undefined)
        await p.waitForTimeout(waitMs)
      }
    }

    const expandAllDisclosures = async (p: Page) => {
      const vp = p.locator('[data-conversation-scroll-engine]')
      const finishedBtn = vp.getByText('Finished working', { exact: false })
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await clickIfCollapsed(finishedBtn, p, 400)
        if (
          await vp
            .getByText('Edit src/parser.ts', { exact: false })
            .first()
            .isVisible()
            .catch(() => false)
        ) {
          break
        }
      }
      for (const label of [
        'Thought',
        'Ran 1 command',
        'Ran 2 commands',
        '1 task',
        'Edit src/parser.ts',
        'Run pnpm test',
        'Run pnpm deploy',
        'Audit edge cases'
      ]) {
        await clickIfCollapsed(vp.getByText(label, { exact: false }), p, 200)
      }
      // Also expand any remaining collapsed disclosure buttons inside the first assistant turn,
      // skipping action-bar menus (e.g., Fork dropdown) and Turn configuration popovers.
      await p.evaluate(() => {
        const vpEl = document.querySelector('[data-conversation-scroll-engine]')
        if (!vpEl) return
        const buttons = Array.from(vpEl.querySelectorAll('button[aria-expanded="false"]'))
        for (const btn of buttons) {
          if (btn.getAttribute('aria-label') === 'Turn configuration') continue
          if (btn.getAttribute('aria-haspopup') === 'menu') continue
          if (btn.closest('[data-assistant-turn-actions]')) continue
          ;(btn as HTMLButtonElement).click()
        }
      })
      await p.waitForTimeout(400)
    }

    const inspectInfoPopover = async (p: Page) => {
      await p.keyboard.press('Escape').catch(() => undefined)
      await p.waitForTimeout(100)
      const vp = p.locator('[data-conversation-scroll-engine]')
      const infoButtons = vp.locator('button[aria-label="Turn configuration"]')
      const count = await infoButtons.count().catch(() => 0)
      const popovers: Array<{ index: number; opened: boolean; text: string }> = []
      for (let i = 0; i < count; i += 1) {
        const btn = infoButtons.nth(i)
        await btn.scrollIntoViewIfNeeded().catch(() => undefined)
        const container = btn.locator('xpath=ancestor::div[@data-assistant-turn-actions][1]/..')
        await container.hover({ force: true }).catch(() => undefined)
        await p.waitForTimeout(150)
        await btn.click({ force: true }).catch(() => undefined)
        let bodyText = ''
        for (let attempt = 0; attempt < 6; attempt += 1) {
          await p.waitForTimeout(150)
          bodyText = await p.evaluate(() => {
            const candidates = Array.from(
              document.querySelectorAll(
                '[role="dialog"], [data-radix-popper-content-wrapper], [data-floating-ui-portal], [data-base-ui-portal], [data-slot="popover-content"]'
              )
            )
            for (const el of candidates) {
              const t = el.textContent?.trim() ?? ''
              if (t.includes('Turn configuration') || t.includes('Tokens') || t.includes('Input')) {
                return t
              }
            }
            return candidates.map((c) => c.textContent?.trim() ?? '').find(Boolean) ?? ''
          })
          if (bodyText.length > 0) break
        }
        await p.keyboard.press('Escape').catch(() => undefined)
        await p.waitForTimeout(150)
        popovers.push({ index: i, opened: bodyText.length > 0, text: bodyText.slice(0, 800) })
      }
      return { buttonCount: count, popovers }
    }

    const roostParityStart = performance.now()
    await navigateToSession(page, workspaceSlug, PARITY_ROOST_SESSION_ID)
    await expect(
      page
        .locator('[data-conversation-scroll-engine]')
        .getByText('Acknowledged the automated review note.', { exact: false })
        .first()
    ).toBeVisible({ timeout: 30000 })
    await page.waitForTimeout(1000)
    await page
      .screenshot({ path: test.info().outputPath('parity-roost.png') })
      .catch(() => undefined)
    const roostCollapsed = await extractParitySnapshot(page)
    await expandAllDisclosures(page)
    await page
      .screenshot({ path: test.info().outputPath('parity-roost-expanded.png') })
      .catch(() => undefined)
    const roostParity = await extractParitySnapshot(page)
    const roostInfoPopover = await inspectInfoPopover(page)
    await record('parity_roost_open', roostParityStart, {
      roostCollapsed,
      roostParity,
      roostInfoPopover
    })

    const loroParityStart = performance.now()
    await navigateToSession(page, workspaceSlug, PARITY_LORO_SESSION_ID)
    await expect(
      page
        .locator('[data-conversation-scroll-engine]')
        .getByText('Acknowledged the automated review note.', { exact: false })
        .first()
    ).toBeVisible({ timeout: 30000 })
    await page.waitForTimeout(1000)
    await page
      .screenshot({ path: test.info().outputPath('parity-loro.png') })
      .catch(() => undefined)
    const loroCollapsed = await extractParitySnapshot(page)
    await expandAllDisclosures(page)
    await page
      .screenshot({ path: test.info().outputPath('parity-loro-expanded.png') })
      .catch(() => undefined)
    const loroParity = await extractParitySnapshot(page)
    const loroInfoPopover = await inspectInfoPopover(page)
    await record('parity_loro_open', loroParityStart, {
      loroCollapsed,
      loroParity,
      loroInfoPopover
    })

    const roostMarkers = roostParity.markers as Record<string, boolean>
    const loroMarkers = loroParity.markers as Record<string, boolean>
    const markerDiffs: Record<string, { roost: boolean; loro: boolean }> = {}
    for (const key of Object.keys({ ...roostMarkers, ...loroMarkers })) {
      if (roostMarkers[key] !== loroMarkers[key]) {
        markerDiffs[key] = { roost: Boolean(roostMarkers[key]), loro: Boolean(loroMarkers[key]) }
      }
    }

    const fullTrace = await readDaemonTrace(dataDir)
    const report = {
      params: { TOTAL_SESSIONS, LARGE_MESSAGE_COUNT },
      timings,
      parity: {
        roost: roostParity,
        loro: loroParity,
        markerDiffs
      },
      diagnostics: {
        listIndexStats: extractListIndexStats(fullTrace).slice(0, 30),
        historySeekStats: extractHistorySeekStats(fullTrace),
        slowRpcs: extractSlowRpcs(fullTrace),
        pageErrors,
        reactErrors,
        canonicalBusyErrors
      }
    }
    const reportPath = test.info().outputPath('scale-report.json')
    await writeFile(reportPath, JSON.stringify(report, null, 2), 'utf8')
    console.log('[scale] REPORT:', JSON.stringify(report, null, 2))
    console.log('[scale] report saved to:', reportPath)

    expect(sendError).toBeNull()
    expect(pageErrors).toEqual([])
    expect(reactErrors).toEqual([])
    expect(canonicalBusyErrors).toEqual([])
  } catch (error) {
    failed = true
    for (const [index, win] of (app?.windows() ?? []).entries()) {
      const shotPath = test.info().outputPath(`failure-scale-${index}.png`)
      await win.screenshot({ path: shotPath, timeout: 5000 }).catch(() => undefined)
    }
    if (existsSync(join(dataDir, 'logs'))) {
      await cp(join(dataDir, 'logs'), test.info().outputPath('logs'), { recursive: true }).catch(
        () => undefined
      )
    }
    if (existsSync(consoleLogPath)) {
      await cp(consoleLogPath, test.info().outputPath('console.log')).catch(() => undefined)
    }
    throw error
  } finally {
    if (app) {
      await closeDesktopApp(app).catch((err) => {
        if (!failed) throw err
      })
    }
    await box.close().catch((err) => {
      if (!failed) throw err
    })
    if (!failed && process.env.LODY_E2E_KEEP_TMP !== '1') {
      await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined)
    } else if (failed) {
      console.log('[scale] preserved temp root:', tmpRoot)
    }
  }
})
