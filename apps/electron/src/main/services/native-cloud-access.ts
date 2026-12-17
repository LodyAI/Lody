import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { app, net } from 'electron'
import {
  buildLoroStreamsTokenEndpoint,
  getLoroStreamsBaseUrl,
  isConvexError,
  isNativeLoroStreamsWebSocketEnabled,
  isWorkspaceServicePrincipalForWorkspace,
  LORO_STREAMS_BUCKET_ID,
  LoroStreamsTokenResponseSchema,
  type MachineId
} from '@lody/shared'
import {
  attachNativeCloudWorkspace,
  type NativeCloudStreamsToken,
  type NativeCloudWorkspace
} from '@lody/shared/node/native-cloud-workspace'
import { scheduleConversationSearchDrop } from '@lody/shared/node/native-conversation-search'
import type { NativeRepoConnection } from '@lody/shared/node/native-repo'
import {
  getLocalProjectVisibilityKey,
  type SessionReadGrants
} from '@lody/shared/session-visibility'
import { z } from 'zod'
import { createDesktopAuthFetch } from '../auth-fetch'
import { getIpcServiceDeps } from '../ipc/ipc-service-deps'
import { desktopE2eeHasWorkspaceIdentity } from './e2ee-account-runtime'
import { emitNativeAccessLost } from './native-encrypted-workspaces'
import type { NativeCloudAccess, NativeCloudVisibility } from './native-session-read'

type RepoClient = NativeRepoConnection['client']

const denied = () => new Error('native_meta_scope_denied')
const VISIBILITY_CACHE_TTL_MS = 15_000

const TRANSIENT_OFFLINE_CODES = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ECONNRESET',
  'ECONNABORTED',
  'EPIPE',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ENETDOWN',
  'EHOSTDOWN',
  'ETIMEDOUT',
  'ESOCKETTIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_ABORTED',
  'ERR_NETWORK',
  'ERR_INTERNET_DISCONNECTED',
  'ERR_NAME_NOT_RESOLVED',
  'ERR_CONNECTION_REFUSED',
  'ERR_CONNECTION_RESET',
  'ERR_CONNECTION_TIMED_OUT',
  'ERR_CONNECTION_CLOSED',
  'ERR_ADDRESS_UNREACHABLE',
  'ERR_NETWORK_CHANGED',
  'ERR_TIMED_OUT',
  'ERR_PROXY_CONNECTION_FAILED',
  'ERR_TUNNEL_CONNECTION_FAILED',
  'FETCH_ERROR'
])

const TRANSIENT_OFFLINE_MESSAGE_PATTERN =
  /\b(?:net::ERR_[A-Z0-9_]+|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ECONNABORTED|EPIPE|ESOCKETTIMEDOUT|ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED|ERR_CONNECTION_REFUSED|ERR_CONNECTION_RESET|ERR_CONNECTION_TIMED_OUT|ERR_NETWORK_CHANGED|ERR_TIMED_OUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|UND_ERR_SOCKET|fetch failed|failed to fetch|network ?error|network request failed|request timed out|socket hang up|the operation was aborted due to timeout)\b/i

const FAIL_CLOSED_CLOUD_MESSAGE_PATTERN =
  /\[CONVEX\b|workspace_access_denied|unauthenticated|not[\s_-]+authenticated|unauthorized|not[\s_-]+authorized|forbidden|authfailed|failed[\s_-]+to[\s_-]+authenticate|not[\s_-]+a[\s_-]+(?:workspace[\s_-]+)?member|access[\s_-]+denied|permission[\s_-]+denied|member[\s_-]+removed|device[\s_-]+revoked|native_meta_scope_denied|native_access_lost|native_cloud_token_refused|native_cloud_convex_token_unavailable/i

const ConvexTokenSchema = z.union([
  z.object({ data: z.object({ token: z.string().min(1) }) }),
  z.object({ token: z.string().min(1) })
])

type AttachedCloudEntry = {
  accountId: string
  generation: number
  handle: Promise<NativeCloudWorkspace>
  abort: AbortController
  dataDir: string
  client: RepoClient
}
const attached = new Map<string, AttachedCloudEntry>()
const inFlight = new Map<
  string,
  { accountId: string; generation: number; epoch: string; promise: Promise<AttachedCloudEntry> }
>()
const workspaceEpochs = new Map<string, number>()
let accountEpoch = 0
const visibilityCache = new Map<
  string,
  { accountId: string; generation: number; value: NativeCloudVisibility; expiresAt: number }
>()

function cloudWorkspaceEpoch(workspaceId: string): string {
  return `${accountEpoch}:${workspaceEpochs.get(workspaceId) ?? 0}`
}

function assertCloudSessionCurrent(
  workspaceId: string,
  accountId: string,
  expectedGeneration: number,
  expectedEpoch: string,
  signal?: AbortSignal
): void {
  if (signal?.aborted) throw new Error('native_access_lost')
  const current = getIpcServiceDeps().authService.getCachedSessionIdentity()
  if (
    current.userId !== accountId ||
    current.generation !== expectedGeneration ||
    cloudWorkspaceEpoch(workspaceId) !== expectedEpoch
  ) {
    throw new Error('native_access_lost')
  }
}

function readNumericStatus(record: { status?: unknown; statusCode?: unknown }): number | undefined {
  if (typeof record.status === 'number') return record.status
  if (typeof record.statusCode === 'number') return record.statusCode
  return undefined
}

function readBetterAuthError(raw: unknown): { status?: number; cause: unknown } | null {
  if (!raw || typeof raw !== 'object' || !('error' in raw)) return null
  const error = (raw as { error?: unknown }).error
  if (error == null) return null
  if (typeof error === 'object') {
    const status = readNumericStatus(error as { status?: unknown; statusCode?: unknown })
    return { ...(status !== undefined ? { status } : {}), cause: error }
  }
  return { cause: error }
}

function isTransientCloudOfflineError(error: unknown): boolean {
  let matchedTransient = false
  let node: unknown = error
  for (let depth = 0; depth < 6 && node != null; depth++) {
    if (typeof node === 'string') {
      if (FAIL_CLOSED_CLOUD_MESSAGE_PATTERN.test(node)) return false
      if (TRANSIENT_OFFLINE_MESSAGE_PATTERN.test(node)) matchedTransient = true
      break
    }
    if (typeof node !== 'object') break
    if (isConvexError(node)) return false
    const record = node as {
      name?: unknown
      status?: unknown
      statusCode?: unknown
      code?: unknown
      message?: unknown
      error?: unknown
      reason?: unknown
      data?: unknown
      cause?: unknown
    }
    if (record.name === 'ConvexError') return false
    const status = readNumericStatus(record)
    if (status !== undefined) {
      if ((status >= 400 && status < 500) || status === 560) return false
      if (status === 0 || (status >= 500 && status < 600)) matchedTransient = true
    }
    if (record.name === 'TimeoutError') matchedTransient = true
    for (const field of [record.message, record.code, record.error, record.reason]) {
      if (typeof field === 'string' && FAIL_CLOSED_CLOUD_MESSAGE_PATTERN.test(field)) return false
    }
    if (record.data !== undefined && record.data !== null) {
      if (typeof record.data === 'string' && FAIL_CLOSED_CLOUD_MESSAGE_PATTERN.test(record.data)) {
        return false
      }
      if (typeof record.data === 'object') {
        const data = record.data as {
          status?: unknown
          statusCode?: unknown
          code?: unknown
          message?: unknown
          error?: unknown
          reason?: unknown
        }
        const dataStatus = readNumericStatus(data)
        if (
          dataStatus !== undefined &&
          ((dataStatus >= 400 && dataStatus < 500) || dataStatus === 560)
        ) {
          return false
        }
        for (const field of [data.message, data.code, data.error, data.reason]) {
          if (typeof field === 'string' && FAIL_CLOSED_CLOUD_MESSAGE_PATTERN.test(field)) {
            return false
          }
        }
      }
    }
    if (typeof record.code === 'string' && TRANSIENT_OFFLINE_CODES.has(record.code)) {
      matchedTransient = true
    }
    if (
      typeof record.message === 'string' &&
      TRANSIENT_OFFLINE_MESSAGE_PATTERN.test(record.message)
    ) {
      matchedTransient = true
    }
    node = record.cause
  }
  return matchedTransient
}

let observingIdentity = false
function observeIdentity() {
  if (observingIdentity) return
  const auth = getIpcServiceDeps().authService
  if (typeof auth.subscribeCachedSessionIdentity !== 'function') return
  observingIdentity = true
  let lastIdentity = auth.getCachedSessionIdentity()
  auth.subscribeCachedSessionIdentity(() => {
    const next = auth.getCachedSessionIdentity()
    if (next.userId === lastIdentity.userId && next.generation === lastIdentity.generation) return
    lastIdentity = next
    accountEpoch += 1
    const current = next.userId
    for (const [workspaceId, pending] of [...inFlight.entries()]) {
      if (pending.accountId !== current || pending.generation !== next.generation) {
        inFlight.delete(workspaceId)
      }
    }
    for (const [workspaceId, entry] of [...attached.entries()]) {
      if (entry.accountId === current && entry.generation === next.generation) continue
      const switchedAccount = entry.accountId !== current
      detachCloudWorkspace(workspaceId)
      if (switchedAccount) {
        void scheduleConversationSearchDrop(entry.dataDir, workspaceId, async () => ({
          client: entry.client
        })).catch(() => {})
      }
    }
    for (const [key, entry] of [...visibilityCache.entries()]) {
      if (entry.accountId !== current || entry.generation !== next.generation) {
        visibilityCache.delete(key)
      }
    }
  })
}

export function detachCloudWorkspace(workspaceId: string) {
  workspaceEpochs.set(workspaceId, (workspaceEpochs.get(workspaceId) ?? 0) + 1)
  emitNativeAccessLost(workspaceId)
  inFlight.delete(workspaceId)
  const entry = attached.get(workspaceId)
  attached.delete(workspaceId)
  visibilityCache.delete(workspaceId)
  if (entry) {
    entry.abort.abort()
    void entry.handle.then((handle) => handle.close()).catch(() => {})
  }
}

const accountHash = (accountId: string) =>
  createHash('sha256').update(accountId).digest('hex').slice(0, 32)
const admittedMarkerPath = (dataDir: string, accountId: string, workspaceId: string) =>
  join(
    dataDir,
    'cloud-admitted',
    accountHash(accountId),
    `${Buffer.from(workspaceId).toString('hex')}.json`
  )

interface PersistedPlaintextAdmission {
  readonly admittedAt: number
  readonly visibility?: {
    readonly visibleMachineIds: string[]
    readonly ownedMachineIds: string[]
    readonly openLocalProjectMachineIds?: string[]
    readonly visibleProjectKeys: string[]
    readonly readSharedSessions: Array<[string, SessionReadGrants]>
  }
}

async function readAdmittedPlaintextMarker(
  dataDir: string,
  accountId: string,
  workspaceId: string
): Promise<PersistedPlaintextAdmission | undefined> {
  try {
    return JSON.parse(
      await readFile(admittedMarkerPath(dataDir, accountId, workspaceId), 'utf8')
    ) as PersistedPlaintextAdmission
  } catch {
    return undefined
  }
}

async function writeAdmittedPlaintextMarker(
  dataDir: string,
  accountId: string,
  workspaceId: string,
  visibility?: NativeCloudVisibility,
  assertCurrent?: () => void
): Promise<void> {
  assertCurrent?.()
  const file = admittedMarkerPath(dataDir, accountId, workspaceId)
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  assertCurrent?.()
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`
  const payload: PersistedPlaintextAdmission = {
    admittedAt: Date.now(),
    ...(visibility
      ? {
          visibility: {
            visibleMachineIds: [...visibility.visibleMachineIds],
            ownedMachineIds: [...visibility.ownedMachineIds],
            openLocalProjectMachineIds: [...(visibility.openLocalProjectMachineIds ?? [])],
            visibleProjectKeys: [...visibility.visibleProjectKeys],
            readSharedSessions: [...visibility.readSharedSessions.entries()]
          }
        }
      : {})
  }
  try {
    await writeFile(temp, JSON.stringify(payload), { mode: 0o600 })
    assertCurrent?.()
    await rename(temp, file)
  } catch (error) {
    await unlink(temp).catch(() => {})
    throw error
  }
}

function hydrateVisibility(
  persisted: PersistedPlaintextAdmission['visibility']
): NativeCloudVisibility | undefined {
  if (!persisted) return undefined
  return {
    visibleMachineIds: new Set(persisted.visibleMachineIds as MachineId[]),
    ownedMachineIds: new Set(persisted.ownedMachineIds as MachineId[]),
    openLocalProjectMachineIds: new Set(
      (persisted.openLocalProjectMachineIds ?? []) as MachineId[]
    ),
    visibleProjectKeys: new Set(persisted.visibleProjectKeys),
    readSharedSessions: new Map(persisted.readSharedSessions)
  }
}

async function clearAdmittedPlaintextMarker(
  dataDir: string,
  accountId: string,
  workspaceId: string
): Promise<void> {
  await unlink(admittedMarkerPath(dataDir, accountId, workspaceId)).catch(() => {})
}

async function resolveConvexToken(
  expectedAccountId: string,
  expectedGeneration?: number,
  signal?: AbortSignal
): Promise<string> {
  if (signal?.aborted) throw new Error('native_access_lost')
  const auth = getIpcServiceDeps().authService
  const identity = auth.getCachedSessionIdentity()
  if (
    !identity.userId ||
    identity.userId !== expectedAccountId ||
    (expectedGeneration !== undefined && identity.generation !== expectedGeneration)
  ) {
    throw expectedGeneration !== undefined ? new Error('native_access_lost') : denied()
  }
  const timeoutSignal = AbortSignal.timeout(10_000)
  const tokenSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
  const raw = await auth.convexToken(undefined, tokenSignal)
  if (signal?.aborted) throw new Error('native_access_lost')
  const parsed = ConvexTokenSchema.safeParse(raw)
  if (!parsed.success) {
    const authError = readBetterAuthError(raw)
    if (authError?.status !== undefined) {
      throw Object.assign(new Error(`native_cloud_convex_token_http_${authError.status}`), {
        status: authError.status,
        cause: authError.cause
      })
    }
    throw Object.assign(
      new Error('native_cloud_convex_token_unavailable'),
      authError ? { cause: authError.cause } : {}
    )
  }
  const latest = auth.getCachedSessionIdentity()
  if (
    latest.userId !== expectedAccountId ||
    (expectedGeneration !== undefined && latest.generation !== expectedGeneration)
  ) {
    throw expectedGeneration !== undefined ? new Error('native_access_lost') : denied()
  }
  return 'data' in parsed.data ? parsed.data.data.token : parsed.data.token
}

const authFetch = () =>
  createDesktopAuthFetch({
    whenReady: () => app.whenReady(),
    fetch: (input, init) => net.fetch(input, init)
  })

async function requestPlaintextStreamsToken(
  dataDir: string,
  accountId: string,
  workspaceId: string,
  client: RepoClient,
  options: {
    rejectedToken?: string
    expectedGeneration: number
    expectedEpoch: string
    signal?: AbortSignal
  }
): Promise<NativeCloudStreamsToken> {
  const { rejectedToken, expectedGeneration, expectedEpoch, signal } = options
  const siteUrl = import.meta.env.VITE_CONVEX_SITE_URL?.trim()
  if (!siteUrl) throw new Error('native_cloud_site_url_missing')
  const assertCurrent = () => {
    try {
      assertCloudSessionCurrent(workspaceId, accountId, expectedGeneration, expectedEpoch, signal)
    } catch (error) {
      const currentEntry = attached.get(workspaceId)
      if (
        currentEntry?.accountId === accountId &&
        currentEntry?.generation === expectedGeneration
      ) {
        detachCloudWorkspace(workspaceId)
      }
      throw error
    }
  }
  assertCurrent()
  let convexToken: string
  try {
    convexToken = await resolveConvexToken(accountId, expectedGeneration, signal)
  } catch (error) {
    assertCurrent()
    throw error
  }
  assertCurrent()
  const timeoutSignal = AbortSignal.timeout(10_000)
  const requestSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
  let response: Response
  try {
    response = await authFetch()(buildLoroStreamsTokenEndpoint(siteUrl), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${convexToken}`
      },
      body: JSON.stringify({
        workspaceId,
        ...(rejectedToken ? { rejectedToken } : {})
      }),
      signal: requestSignal
    })
  } catch (error) {
    assertCurrent()
    throw error
  }
  if (response.status === 401 || response.status === 403) {
    const current = getIpcServiceDeps().authService.getCachedSessionIdentity()
    if (current.userId !== accountId) {
      await clearAdmittedPlaintextMarker(dataDir, accountId, workspaceId)
    }
    assertCloudSessionCurrent(workspaceId, accountId, expectedGeneration, expectedEpoch, signal)
    detachCloudWorkspace(workspaceId)
    await clearAdmittedPlaintextMarker(dataDir, accountId, workspaceId)
    await scheduleConversationSearchDrop(dataDir, workspaceId, async () => ({ client })).catch(
      () => {}
    )
    throw Object.assign(new Error(`native_cloud_token_refused_${response.status}`), {
      status: response.status
    })
  }
  if (!response.ok) {
    assertCurrent()
    throw Object.assign(new Error(`native_cloud_token_http_${response.status}`), {
      status: response.status
    })
  }
  const parsed = LoroStreamsTokenResponseSchema.parse(await response.json())
  assertCurrent()
  return {
    token: parsed.token,
    expiresIn: parsed.expiresIn,
    gatewayBaseUrl: getLoroStreamsBaseUrl(
      parsed.gatewayBaseUrl ?? import.meta.env.VITE_LORO_STREAMS_BASE_URL
    ),
    bucketId: LORO_STREAMS_BUCKET_ID
  }
}

async function fetchWorkspaceVisibility(
  dataDir: string,
  accountId: string,
  workspaceId: string,
  expectedGeneration?: number,
  expectedEpoch?: string,
  signal?: AbortSignal
): Promise<NativeCloudVisibility> {
  const initialIdentity = getIpcServiceDeps().authService.getCachedSessionIdentity()
  const currentGen = expectedGeneration ?? initialIdentity.generation
  const epoch = expectedEpoch ?? cloudWorkspaceEpoch(workspaceId)
  const activeEntry = attached.get(workspaceId)
  const entrySignal =
    signal ??
    (activeEntry && activeEntry.accountId === accountId && activeEntry.generation === currentGen
      ? activeEntry.abort.signal
      : undefined)
  const assertCurrent = () =>
    assertCloudSessionCurrent(workspaceId, accountId, currentGen, epoch, entrySignal)
  assertCurrent()
  const cached = visibilityCache.get(workspaceId)
  if (
    cached &&
    cached.accountId === accountId &&
    cached.generation === currentGen &&
    Date.now() < cached.expiresAt
  ) {
    return cached.value
  }
  const deploymentUrl = import.meta.env.VITE_CONVEX_DEPLOY_URL?.trim()
  if (!deploymentUrl) {
    if (cached && cached.accountId === accountId && cached.generation === currentGen) {
      return cached.value
    }
    const persisted = hydrateVisibility(
      (await readAdmittedPlaintextMarker(dataDir, accountId, workspaceId))?.visibility
    )
    assertCurrent()
    if (persisted) return persisted
    throw new Error('native_cloud_deploy_url_missing')
  }
  try {
    const [token, { ConvexHttpClient }, { api }] = await Promise.all([
      resolveConvexToken(accountId, currentGen, entrySignal),
      import('convex/browser'),
      import('@lody/cloud-api')
    ])
    assertCurrent()
    const baseFetch = authFetch()
    const visibilityFetch: typeof fetch = async (input, init) => {
      assertCurrent()
      const timeoutSignal = AbortSignal.timeout(10_000)
      const signals: AbortSignal[] = [timeoutSignal]
      if (init?.signal) signals.push(init.signal)
      if (entrySignal) signals.push(entrySignal)
      const requestSignal = AbortSignal.any(signals)
      const response = await baseFetch(input, { ...init, signal: requestSignal })
      if (!response.ok && response.status !== 560) {
        const body = await response.text().catch(() => '')
        throw Object.assign(
          new Error(
            body
              ? `native_cloud_convex_http_${response.status}: ${body}`
              : `native_cloud_convex_http_${response.status}`
          ),
          { status: response.status }
        )
      }
      return response
    }
    const client = new ConvexHttpClient(deploymentUrl, {
      auth: token,
      logger: false,
      fetch: visibilityFetch
    })
    const [machines, projects, sessionAccess] = await Promise.all([
      client.query(api.machines.listVisibleMachines as never, { workspaceId } as never) as Promise<
        Array<{
          machineId: string
          ownerUserId: string
          sharedWithTeam?: boolean
          updatedAt?: number
        }>
      >,
      client.query(
        api.localProjects.listVisibleLocalProjects as never,
        { workspaceId } as never
      ) as Promise<Array<{ machineId: string; localProjectId: string }>>,
      client.query(api.machines.listSessionAccess as never, { workspaceId } as never) as Promise<
        Array<{
          machineId: string
          readSharedSessionIds: string[]
          memberReadSharedSessions?: Array<{ sessionId: string; userId: string }>
        }>
      >
    ])
    const visibleMachineIds = new Set<MachineId>()
    const ownedMachineIds = new Set<MachineId>()
    const openLocalProjectMachineIds = new Set<MachineId>()
    for (const machine of machines) {
      const id = machine.machineId as MachineId
      visibleMachineIds.add(id)
      if (machine.ownerUserId === accountId) {
        ownedMachineIds.add(id)
      } else if (
        isWorkspaceServicePrincipalForWorkspace(machine.ownerUserId, workspaceId) &&
        machine.sharedWithTeam === true &&
        (machine.updatedAt ?? 0) > 0
      ) {
        openLocalProjectMachineIds.add(id)
      }
    }
    const visibleProjectKeys = new Set<string>()
    for (const project of projects) {
      visibleProjectKeys.add(
        getLocalProjectVisibilityKey(project.machineId, project.localProjectId)
      )
    }
    const readSharedSessions = new Map<string, SessionReadGrants>()
    for (const entry of sessionAccess) {
      readSharedSessions.set(entry.machineId, {
        machineId: entry.machineId,
        readSharedSessionIds: entry.readSharedSessionIds,
        ...(entry.memberReadSharedSessions
          ? { memberReadSharedSessions: entry.memberReadSharedSessions }
          : {})
      })
    }
    const value: NativeCloudVisibility = {
      visibleMachineIds,
      ownedMachineIds,
      openLocalProjectMachineIds,
      visibleProjectKeys,
      readSharedSessions
    }
    assertCurrent()
    visibilityCache.set(workspaceId, {
      accountId,
      generation: currentGen,
      value,
      expiresAt: Date.now() + VISIBILITY_CACHE_TTL_MS
    })
    void writeAdmittedPlaintextMarker(dataDir, accountId, workspaceId, value, assertCurrent).catch(
      () => {}
    )
    return value
  } catch (error) {
    assertCurrent()
    if (!isTransientCloudOfflineError(error)) throw error
    if (cached && cached.accountId === accountId && cached.generation === currentGen) {
      return cached.value
    }
    const persisted = hydrateVisibility(
      (await readAdmittedPlaintextMarker(dataDir, accountId, workspaceId))?.visibility
    )
    assertCurrent()
    if (persisted) return persisted
    throw error
  }
}

export async function cloudReaderAccount(workspaceId: string): Promise<string> {
  const identity = getIpcServiceDeps().authService.getCachedSessionIdentity()
  if (!identity.userId) throw denied()
  if (await desktopE2eeHasWorkspaceIdentity(identity.userId, workspaceId)) throw denied()
  return identity.userId
}

export async function admitNativeCloudReader(
  workspaceId: string,
  connection: { client: RepoClient; dataDir: string }
): Promise<NativeCloudAccess> {
  observeIdentity()
  const auth = getIpcServiceDeps().authService
  const identity = auth.getCachedSessionIdentity()
  if (!identity.userId) throw denied()
  const accountId = identity.userId
  const identityGeneration = identity.generation
  const epoch = cloudWorkspaceEpoch(workspaceId)
  if (await desktopE2eeHasWorkspaceIdentity(accountId, workspaceId)) throw denied()
  assertCloudSessionCurrent(workspaceId, accountId, identityGeneration, epoch)

  let entry = attached.get(workspaceId)
  if (entry && (entry.accountId !== accountId || entry.generation !== identityGeneration)) {
    detachCloudWorkspace(workspaceId)
    entry = undefined
  }
  const activeEpoch = cloudWorkspaceEpoch(workspaceId)
  const assertAttachCurrent = (signal?: AbortSignal) =>
    assertCloudSessionCurrent(workspaceId, accountId, identityGeneration, activeEpoch, signal)
  if (!entry) {
    const pending = inFlight.get(workspaceId)
    if (
      pending &&
      pending.accountId === accountId &&
      pending.generation === identityGeneration &&
      pending.epoch === activeEpoch
    ) {
      entry = await pending.promise
    } else {
      const opening = (async (): Promise<AttachedCloudEntry> => {
        let initialGrant: NativeCloudStreamsToken | undefined
        try {
          initialGrant = await requestPlaintextStreamsToken(
            connection.dataDir,
            accountId,
            workspaceId,
            connection.client,
            {
              expectedGeneration: identityGeneration,
              expectedEpoch: activeEpoch
            }
          )
          assertAttachCurrent()
          const existing = await readAdmittedPlaintextMarker(
            connection.dataDir,
            accountId,
            workspaceId
          )
          assertAttachCurrent()
          await writeAdmittedPlaintextMarker(
            connection.dataDir,
            accountId,
            workspaceId,
            hydrateVisibility(existing?.visibility),
            assertAttachCurrent
          ).catch(() => {})
        } catch (error) {
          if ((error as Error | null)?.message === 'native_access_lost') throw error
          if ((error as Error | null)?.message === 'native_meta_scope_denied') throw error
          assertAttachCurrent()
          if (!isTransientCloudOfflineError(error)) throw denied()
          const previouslyAdmitted = await readAdmittedPlaintextMarker(
            connection.dataDir,
            accountId,
            workspaceId
          )
          assertAttachCurrent()
          if (!previouslyAdmitted) throw denied()
        }
        assertAttachCurrent()
        const previous = attached.get(workspaceId)
        if (previous) {
          attached.delete(workspaceId)
          previous.abort.abort()
          void previous.handle.then((resolved) => resolved.close()).catch(() => {})
        }
        let configureFailures = 0
        let firstToken = initialGrant
        const abort = new AbortController()
        const handle = attachNativeCloudWorkspace({
          client: connection.client,
          workspaceId,
          signal: abort.signal,
          streamsToken: async (rejectedToken) => {
            if (!rejectedToken && firstToken) {
              assertAttachCurrent(abort.signal)
              const grant = firstToken
              firstToken = undefined
              return grant
            }
            return requestPlaintextStreamsToken(
              connection.dataDir,
              accountId,
              workspaceId,
              connection.client,
              {
                ...(rejectedToken ? { rejectedToken } : {}),
                expectedGeneration: identityGeneration,
                expectedEpoch: activeEpoch,
                signal: abort.signal
              }
            )
          },
          onRemoteConfigureFailure: (error) => {
            if (configureFailures++ % 10 === 0)
              console.warn('[native-meta] cloud remote not configured yet; retrying', {
                attempts: configureFailures,
                code: String((error as Error | null)?.message ?? error)
                  .replace(/\?[^\s"']*/g, '?…')
                  .slice(0, 120)
              })
          },
          webSocket: isNativeLoroStreamsWebSocketEnabled(
            import.meta.env.VITE_LORO_STREAMS_WS_ENABLED ?? '0'
          )
        })
        try {
          assertAttachCurrent(abort.signal)
        } catch (error) {
          abort.abort()
          void handle.then((resolved) => resolved.close()).catch(() => {})
          throw error
        }
        const created: AttachedCloudEntry = {
          accountId,
          generation: identityGeneration,
          handle,
          abort,
          dataDir: connection.dataDir,
          client: connection.client
        }
        const displaced = attached.get(workspaceId)
        if (displaced && displaced.handle !== handle) {
          displaced.abort.abort()
          void displaced.handle.then((resolved) => resolved.close()).catch(() => {})
        }
        attached.set(workspaceId, created)
        handle.catch(() => {
          if (attached.get(workspaceId) === created) attached.delete(workspaceId)
        })
        return created
      })()
      const flight = {
        accountId,
        generation: identityGeneration,
        epoch: activeEpoch,
        promise: opening
      }
      inFlight.set(workspaceId, flight)
      try {
        entry = await opening
      } finally {
        if (inFlight.get(workspaceId) === flight) inFlight.delete(workspaceId)
      }
    }
  }
  await entry.handle
  assertAttachCurrent()
  return {
    kind: 'cloud',
    accountId,
    mayWrite: true,
    readWorkspaceVisibility: () =>
      fetchWorkspaceVisibility(
        connection.dataDir,
        accountId,
        workspaceId,
        identityGeneration,
        activeEpoch,
        entry.abort.signal
      )
  }
}
