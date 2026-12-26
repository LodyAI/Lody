import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import http from 'node:http'
import { once } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { copyFile } from 'node:fs/promises'
import {
  StreamsCrdt,
  createLoroDocAdapter,
  type PayloadProtectionProvider
} from '../../cli/node_modules/@loro-dev/streams-crdt/dist/loro.js'
import { createFlockAdapter } from '../../cli/node_modules/@loro-dev/streams-crdt/dist/flock.js'
import { encodeStreamsRoomAdditionalData } from '../../cli/node_modules/loro-repo/dist/transport/streams.js'
import {
  DataPlaneTestClient,
  LoroDoc,
  LoroMap,
  Flock,
  appendSessionUserTurn
} from '../../cli-rs/parity-e2e/harness.mts'
import {
  createLoroStreamUrl,
  getLoroSessionStreamId
} from '../../../packages/shared/src/loro-streams-routing.ts'
import { inspectContentFrame } from '../../../packages/e2ee-core/src/protocol/index.ts'
import type { SessionId, WorkspaceId } from '../../../packages/shared/src/ids.ts'
import type { E2eeContentOpen } from '../../../packages/platform/src/e2ee-workspaces.ts'
import { repoRoot, readDaemonInfo } from '../../cli-rs/parity-e2e/e2ee-e2e-lib.mts'
import { recordScheduleAuthorization } from '../../../packages/shared/src/schedule-authorization.ts'
import {
  decodeE2eeIntentRecord,
  E2EE_INTENT_KIND
} from '../../../packages/shared/src/e2ee-execution-intent.ts'
import {
  buildScheduleRegistryRow,
  getLoroScheduleStreamId,
  getScheduleRegistryFlockDocId,
  scheduleDefinitionFingerprint,
  scheduleOwnSessionId,
  scheduleRegistryKeys
} from '../../../packages/shared/src/schedule-registry.ts'
import type { ScheduleDocument } from '../../../packages/shared/src/schedule-types.ts'
import { build } from '../../cli/node_modules/esbuild/lib/main.js'
import { Effect } from '../../cli/node_modules/effect/dist/index.js'
import { makeEncryptedStreamsChannel } from '../../../packages/loro-streams-rpc/src/e2ee-streams.ts'
import { createLoroStreamsJsonStreamClient } from '../../../packages/loro-streams-rpc/src/rpc.ts'
import { E2eeFeatureInputSchema } from '../../../packages/shared/src/e2ee-rpc.ts'

export { startMobileSelfhostServer } from '../../cli-rs/parity-e2e/mobile-selfhost-server.mts'
export {
  allocateE2eeHostEndpoint,
  assertProcessGone,
  createIsolatedE2eeSandbox,
  readDaemonInfo,
  seedCliAccount,
  scanDirectoryForCanaries,
  runCommand,
  repoRoot
} from '../../cli-rs/parity-e2e/e2ee-e2e-lib.mts'

type Invoke = (channel: string, ...args: unknown[]) => Promise<any>
type Room = { kind: 'doc'; docId: string } | { kind: 'flock'; flockDocId: string }

async function stream(
  ipc: Invoke,
  id: string,
  room: Room,
  streamId: string,
  write?: (doc: any) => void
) {
  const { token, gatewayBaseUrl } = await ipc('e2ee.contentStreamsToken', id)
  const { epoch, genesisHash } = await ipc('e2ee.status', id)
  const streamUrl = createLoroStreamUrl({ baseUrl: gatewayBaseUrl, bucketId: 'lody-ec', streamId })
  if (write) {
    const created = await fetch(streamUrl, {
      method: 'PUT',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/octet-stream' }
    })
    assert.ok(created.ok || created.status === 409, 'create stream: ' + created.status)
  }
  const bind = (bytes: Uint8Array) =>
    encodeStreamsRoomAdditionalData('lody-e2ee:' + genesisHash, room, bytes)
  const frames: E2eeContentOpen[] = []
  const provider: PayloadProtectionProvider = {
    maxSealOverheadBytes: 4096,
    seal: async ({ context, plaintext, additionalData }) => {
      const header = Uint8Array.of(context.kind === 'snapshot' ? 4 : 3)
      return ipc('e2ee.seal', id, {
        epoch,
        room,
        context,
        plaintext,
        additionalData: bind(additionalData(header))
      })
    },
    open: async (req) => {
      const frame = { room, ...req, additionalData: bind(req.additionalData) }
      const result = await ipc('e2ee.openContent', id, frame)
      frames.push(frame)
      return result
    }
  }
  const doc = room.kind === 'doc' ? new LoroDoc() : new Flock(randomUUID())
  const adapter = room.kind === 'doc' ? createLoroDocAdapter(doc) : createFlockAdapter(doc)
  const client = new StreamsCrdt({
    streamUrl,
    adapter,
    auth: token,
    e2ee: { provider, readPolicy: 'encrypted-only', writePolicy: 'encrypt' }
  })
  try {
    const joined = await client.join()
    assert.ok(joined.ok, 'encrypted join: ' + JSON.stringify(joined))
    if (write) {
      write(doc)
      doc.commit()
      const synced = await client.sync()
      assert.ok(synced.ok, 'encrypted sync: ' + JSON.stringify(synced))
    }
    return { doc, frames }
  } finally {
    await client.close()
  }
}

export async function session(ipc: Invoke, id: string, sid: string, message?: string) {
  const { doc, frames } = await stream(
    ipc,
    id,
    { kind: 'doc', docId: 'session-' + sid },
    getLoroSessionStreamId(id as WorkspaceId, sid as SessionId),
    message ? (d) => appendSessionUserTurn(d, sid, randomUUID(), message) : undefined
  )
  return { history: doc.toJSON().history ?? [], preview: doc.toJSON().preview, frames }
}

export function frameEpoch(frame: E2eeContentOpen) {
  const parsed = inspectContentFrame(
    frame.sealed,
    frame.context.kind === 'snapshot' ? 'doc-snapshot' : 'doc-update'
  )
  assert.equal(parsed._tag, 'Success')
  return parsed.success.epoch
}

export async function desktopAuthSite(origin: string) {
  const site = http.createServer((req, res) => {
    if (!req.url?.startsWith('/api/auth/')) {
      res.writeHead(404).end()
      return
    }
    const headers: Record<string, string> = {
      'access-control-allow-origin': 'null',
      'access-control-allow-credentials': 'true',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-allow-headers':
        'authorization, content-type, better-auth-cookie, x-skip-oauth-proxy, cookie',
      'access-control-expose-headers': 'Set-Better-Auth-Cookie'
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, headers).end()
      return
    }
    const upstream = http.request(
      origin,
      { method: req.method, path: req.url, headers: req.headers },
      (reply) => {
        res.writeHead(reply.statusCode!, { ...reply.headers, ...headers })
        reply.pipe(res)
      }
    )
    upstream.on('error', (e) => res.destroy(e))
    req.pipe(upstream)
  })
  site.listen(0, '127.0.0.1')
  await once(site, 'listening')
  const address = site.address()
  assert.ok(address && typeof address === 'object')
  return {
    url: 'http://127.0.0.1:' + address.port,
    close: async () => {
      site.closeAllConnections()
      await new Promise<void>((done, fail) => site.close((err) => (err ? fail(err) : done())))
    }
  }
}

async function openDataPlane(dataDir: string) {
  const run = await readDaemonInfo(dataDir)
  assert.ok('dataPlaneSocketPath' in run && typeof run.dataPlaneSocketPath === 'string')
  const dp = new DataPlaneTestClient(run.dataPlaneSocketPath, run.token)
  await dp.connect()
  return dp
}

export async function scheduleProject(
  ipc: Invoke,
  dataDir: string,
  id: string,
  machineId: string,
  rootPath: string,
  userId: string
) {
  const result = await ipc('localProjects.control', {
    type: 'local-project/add',
    machineId,
    rootPath,
    workspace: id
  })
  assert.equal(result.ok, true, result.error)
  const project = result.result.localProjectId
  assert.ok(project)
  const acp = process.env.LODY_SCRIPTED_ACP_BIN
  assert.ok(acp && existsSync(acp))
  const cfgId = 'cfg-' + randomUUID()
  const saved = await ipc('machineRpc.send', {
    workspaceId: id,
    machineId,
    method: 'machine/agent-config',
    params: {
      action: 'save',
      operationId: randomUUID(),
      expectedRevision: null,
      config: {
        id: cfgId,
        machineId,
        cliType: 'custom',
        agentType: 'scripted-acp',
        name: 'Scripted ACP',
        description: 'Desktop schedule',
        env: {},
        customAcp: { command: acp, args: [] }
      }
    }
  })
  assert.equal(saved?.ok, true, JSON.stringify(saved))
  assert.equal(saved?.result?.outcome?.ok, true, JSON.stringify(saved))
  const dp = await openDataPlane(dataDir)
  try {
    const mf = { scope: 'flock-doc' as const, flockDocId: id + ':mf:' + machineId }
    const machine = 'machine-' + machineId
    const metaRoom = { scope: 'meta' as const }
    const peer = randomUUID()
    const snap = await dp.join(id, peer, metaRoom)
    const f = new Flock(peer)
    if (snap.payload?.bundle) f.importJson(snap.payload.bundle)
    f.set(['e', machine], true)
    f.set(['m', machine, 'ownerUserId'], userId)
    f.set(['m', machine, 'hostType'], 'user')
    dp.sendUpdate(id, peer, metaRoom, { kind: 'flock-json', bundle: f.exportJson() })
    const check = await dp.join(id, randomUUID(), metaRoom)
    const observed = new Flock(randomUUID())
    observed.importJson(check.payload.bundle)
    assert.equal(observed.get(['m', machine, 'ownerUserId']), userId)

    const deadline = Date.now() + 10_000
    let projected = false
    while (Date.now() < deadline) {
      const mfSnap = await dp.join(id, randomUUID(), mf)
      const mfFlock = new Flock(randomUUID())
      if (mfSnap.payload?.bundle) mfFlock.importJson(mfSnap.payload.bundle)
      if (mfFlock.get(['agentConfig', cfgId])?.id === cfgId) {
        projected = true
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    assert.ok(projected, `agentConfig ${cfgId} not projected to mfRoom`)
  } finally {
    await dp.close()
  }
  return { localProjectId: project, agentConfigId: cfgId }
}

export async function publishSchedules(
  ipc: Invoke,
  id: string,
  ownerId: string,
  machineId: string,
  project: {
    localProjectId: import('../../../packages/shared/src/project.ts').LocalProjectId
    agentConfigId: string
  },
  replies: { valid: string; tampered: string }
) {
  const workspace = id as WorkspaceId
  const now = Date.now()
  const status = await ipc('e2ee.status', id)
  const rows: ScheduleDocument[] = []
  for (const variant of ['tampered', 'valid'] as const) {
    const scheduleId = 'scheduled-' + randomUUID()
    const document: ScheduleDocument = {
      definition: {
        scheduleId,
        title: 'Desktop schedule',
        ownerId,
        machineId,
        enabled: true,
        activationId: randomUUID(),
        activeFrom: now - 60000,
        trigger: { kind: 'once', at: new Date(now - 5000).toISOString() },
        misfirePolicy: { kind: 'run_once' },
        overlapPolicy: 'queue_one',
        agent: { agentConfigId: project.agentConfigId },
        project: { kind: 'local', localProjectId: project.localProjectId },
        destination: { kind: 'own_session', epoch: 1 },
        retryPolicy: { dispatchMaxAttempts: 5, dispatchMaxAgeMs: 3600000 },
        createdAt: now - 60000,
        updatedAt: now - 60000,
        createdBy: ownerId
      },
      prompt: '[SCRIPTED:REPLY:' + replies[variant] + ']',
      timeline: []
    }
    const intent = await ipc('e2ee.signScheduleDeclaration', id, document)
    const parsed = decodeE2eeIntentRecord(intent)
    assert.equal(parsed?.kind, E2EE_INTENT_KIND.scheduleDeclaration)
    assert.equal(Buffer.from(parsed.signerDeviceId).toString('hex'), status.deviceId)
    const bytes = Buffer.from(intent, 'base64url')
    if (variant === 'tampered') bytes[bytes.length - 1] ^= 1
    await stream(
      ipc,
      id,
      { kind: 'doc', docId: 'schedule-' + scheduleId },
      getLoroScheduleStreamId(workspace, scheduleId),
      (doc) => {
        function put(map: InstanceType<typeof LoroMap>, data: object) {
          for (const [key, value] of Object.entries(data)) {
            if (value && typeof value === 'object' && !Array.isArray(value))
              put(map.setContainer(key, new LoroMap()), value)
            else map.set(key, value)
          }
        }
        put(doc.getMap('definition'), document.definition)
        doc.getText('prompt').insert(0, document.prompt)
        doc.getList('timeline')
        recordScheduleAuthorization(doc, document, undefined, bytes.toString('base64url'))
      }
    )
    rows.push(document)
  }
  const flockDocId = getScheduleRegistryFlockDocId(workspace)
  await stream(ipc, id, { kind: 'flock', flockDocId }, flockDocId, (f) => {
    for (const row of rows)
      f.set(scheduleRegistryKeys.schedule(row.definition.scheduleId), buildScheduleRegistryRow(row))
  })
  return rows.map((row) => ({
    scheduleId: row.definition.scheduleId,
    sid: scheduleOwnSessionId(row.definition.scheduleId, 1),
    fingerprint: scheduleDefinitionFingerprint(row)
  }))
}

export function runs(dataDir: string, id: string) {
  const path = join(dataDir, 'schedules.sqlite')
  if (!existsSync(path)) return []
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    return db
      .prepare('SELECT schedule_id, state, payload FROM schedule_runs WHERE workspace_id = ?')
      .all(id)
      .map((r) => ({
        scheduleId: r.schedule_id,
        state: r.state,
        error: JSON.parse(String(r.payload)).errorCode
      }))
  } finally {
    db.close()
  }
}

export async function localHistory(dataDir: string, id: string, sid: string) {
  const dp = await openDataPlane(dataDir)
  try {
    const snap = await dp.join(id, randomUUID(), { scope: 'doc', docId: 'session-' + sid })
    const doc = new LoroDoc()
    if (snap.payload?.dataBase64) doc.import(Buffer.from(snap.payload.dataBase64, 'base64'))
    return doc.toJSON().history ?? []
  } finally {
    await dp.close()
  }
}

export async function previewBinary(root: string, binary: string) {
  const staged = join(root, 'lody')
  await copyFile(binary, staged)
  await build({
    entryPoints: [join(repoRoot, 'apps/cli/src/preview/rust-worker.ts')],
    outfile: join(root, 'lody-preview-worker.mjs'),
    platform: 'node',
    bundle: true,
    format: 'esm',
    keepNames: true,
    banner: {
      js: "import {createRequire} from 'node:module';const require=createRequire(import.meta.url);"
    }
  })
  return staged
}

/** Electron owns the retained original and verifies the response from the Streams channel. */
export async function remotePreviewStatus(
  ipc: Invoke,
  workspaceId: string,
  machineId: string,
  sessionId: string,
  requestedByUserId: string
) {
  const input = E2eeFeatureInputSchema.parse({
    requestId: randomUUID().replaceAll('-', ''),
    request: {
      workspaceId,
      machineId,
      method: 'session/preview-status',
      params: { sessionId, requestedByUserId }
    }
  })
  const prepared = await ipc('e2ee.prepareFeatureRpc', workspaceId, input)
  assert.equal(prepared.requestId, input.requestId)
  assert.equal(prepared.targetMachineId, machineId)
  assert.equal(prepared.e2eeIntent, undefined)
  const { token, gatewayBaseUrl } = await ipc(
    'e2ee.contentStreamsToken',
    workspaceId,
    undefined,
    true
  )
  const client = createLoroStreamsJsonStreamClient({
    bucketId: 'lody-ec',
    baseUrl: gatewayBaseUrl,
    getToken: async () => token
  })
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const channel = yield* makeEncryptedStreamsChannel({
          workspaceId,
          requesterDevice: prepared.requesterDevice,
          requesterDeviceId: prepared.requesterDeviceId,
          client,
          acceptResponse: async (_, original, frame) =>
            (await ipc('e2ee.acceptFeatureRpcResponse', workspaceId, original, frame)) ?? undefined
        })
        return yield* channel.send(prepared, input, 15000)
      })
    )
  )
}

export async function previewSession(
  dir: string,
  id: string,
  machineId: string,
  userId: string,
  sid: string
) {
  const dp = await openDataPlane(dir)
  try {
    const room = { scope: 'meta' as const }
    const peer = randomUUID()
    const meta = new Flock(peer)
    const snap = await dp.join(id, peer, room)
    if (snap.payload?.bundle) meta.importJson(snap.payload.bundle)
    const key = 'session-' + sid
    meta.set(['e', key], true)
    for (const [field, value] of Object.entries({
      id: sid,
      machineId,
      userId,
      isArchived: false,
      historyBackend: 'loro',
      createdAt: new Date().toISOString()
    }))
      meta.set(['m', key, field], value)
    dp.sendUpdate(id, peer, room, { kind: 'flock-json', bundle: meta.exportJson() })
    const check = await dp.join(id, randomUUID(), room)
    const confirmed = new Flock(randomUUID())
    confirmed.importJson(check.payload.bundle)
    assert.equal(confirmed.get(['m', key, 'userId']), userId)
  } finally {
    await dp.close()
  }
}

export async function reportPreview(
  dir: string,
  workspaceId: string,
  machineId: string,
  sessionId: string,
  root: string,
  target: object
) {
  const run = await readDaemonInfo(dir)
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'lody_report_preview_candidate', arguments: target }
  })
  await new Promise<void>((done, fail) => {
    const req = http.request(
      {
        socketPath: run.controlSocketPath,
        path: '/mcp-control',
        method: 'POST',
        signal: AbortSignal.timeout(15000),
        headers: {
          'x-lody-local-control': '1',
          'x-lody-local-token': run.token,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
          'x-lody-mcp-session-id': sessionId,
          'x-lody-mcp-workspace-id': workspaceId,
          'x-lody-mcp-machine-id': machineId,
          'x-lody-mcp-workdir-b64': Buffer.from(root).toString('base64url')
        }
      },
      (res) => {
        let raw = ''
        res.setEncoding('utf8').on('data', (c) => {
          raw += c
        })
        res.on('error', fail)
        res.on('end', () => {
          try {
            assert.equal(res.statusCode, 200, raw)
            const result = JSON.parse(raw).result
            assert.equal(JSON.parse(result.content[0].text).ok, true, raw)
            done()
          } catch (error) {
            fail(error)
          }
        })
      }
    )
    req.on('error', fail)
    req.end(body)
  })
}

export async function previewTarget(text: string) {
  const target = http.createServer((_req, res) =>
    res.writeHead(200, { 'content-type': 'text/html' }).end('<main>' + text + '</main>')
  )
  target.listen(0, '127.0.0.1')
  await once(target, 'listening')
  const address = target.address()
  assert.ok(address && typeof address === 'object')
  return {
    target: { protocol: 'http', host: '127.0.0.1', port: address.port, path: '/' + text },
    close: async () => {
      target.closeAllConnections()
      await new Promise<void>((done, fail) => target.close((err) => (err ? fail(err) : done())))
    }
  }
}
