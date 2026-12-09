import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { app, net } from 'electron'
import {
  buildLoroStreamsTokenEndpoint,
  getLoroStreamsBaseUrl,
  isNativeLoroStreamsWebSocketEnabled,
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

const ConvexTokenSchema = z.union([
  z.object({ data: z.object({ token: z.string().min(1) }) }),
  z.object({ token: z.string().min(1) })
])

const attached = new Map<
  string,
  {
    accountId: string
    handle: Promise<NativeCloudWorkspace>
    dataDir: string
    client: RepoClient
  }
>()
const visibilityCache = new Map<
  string,
  { accountId: string; value: NativeCloudVisibility; expiresAt: number }
>()

let observingIdentity = false
function observeIdentity() {
  if (observingIdentity) return
  const auth = getIpcServiceDeps().authService
  if (typeof auth.subscribeCachedSessionIdentity !== 'function') return
  observingIdentity = true
  auth.subscribeCachedSessionIdentity(() => {
    const current = auth.getCachedSessionIdentity().userId
    for (const [workspaceId, entry] of [...attached.entries()]) {
      if (entry.accountId === current) continue
      detachCloudWorkspace(workspaceId)
      void scheduleConversationSearchDrop(entry.dataDir, workspaceId, async () => ({
        client: entry.client
      })).catch(() => {})
    }
    for (const [key, entry] of [...visibilityCache.entries()]) {
      if (entry.accountId !== current) visibilityCache.delete(key)
    }
  })
}

export function detachCloudWorkspace(workspaceId: string) {
  emitNativeAccessLost(workspaceId)
  const entry = attached.get(workspaceId)
  attached.delete(workspaceId)
  visibilityCache.delete(workspaceId)
  if (entry) void entry.handle.then((handle) => handle.close()).catch(() => {})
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
  visibility?: NativeCloudVisibility
): Promise<void> {
  const file = admittedMarkerPath(dataDir, accountId, workspaceId)
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const temp = `${file}.${process.pid}.tmp`
  const payload: PersistedPlaintextAdmission = {
    admittedAt: Date.now(),
    ...(visibility
      ? {
          visibility: {
            visibleMachineIds: [...visibility.visibleMachineIds],
            ownedMachineIds: [...visibility.ownedMachineIds],
            visibleProjectKeys: [...visibility.visibleProjectKeys],
            readSharedSessions: [...visibility.readSharedSessions.entries()]
          }
        }
      : {})
  }
  await writeFile(temp, JSON.stringify(payload), { mode: 0o600 })
  await rename(temp, file)
}

function hydrateVisibility(
  persisted: PersistedPlaintextAdmission['visibility']
): NativeCloudVisibility | undefined {
  if (!persisted) return undefined
  return {
    visibleMachineIds: new Set(persisted.visibleMachineIds as MachineId[]),
    ownedMachineIds: new Set(persisted.ownedMachineIds as MachineId[]),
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

async function resolveConvexToken(expectedAccountId: string): Promise<string> {
  const auth = getIpcServiceDeps().authService
  const identity = auth.getCachedSessionIdentity()
  if (!identity.userId || identity.userId !== expectedAccountId) throw denied()
  const raw = await auth.convexToken(undefined, AbortSignal.timeout(10_000))
  const parsed = ConvexTokenSchema.safeParse(raw)
  if (!parsed.success) throw new Error('native_cloud_convex_token_unavailable')
  const latest = auth.getCachedSessionIdentity()
  if (latest.userId !== expectedAccountId) throw denied()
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
  rejectedToken?: string
): Promise<NativeCloudStreamsToken> {
  const siteUrl = import.meta.env.VITE_CONVEX_SITE_URL?.trim()
  if (!siteUrl) throw new Error('native_cloud_site_url_missing')
  const convexToken = await resolveConvexToken(accountId)
  const response = await authFetch()(buildLoroStreamsTokenEndpoint(siteUrl), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${convexToken}`
    },
    body: JSON.stringify({
      workspaceId,
      ...(rejectedToken ? { rejectedToken } : {})
    }),
    signal: AbortSignal.timeout(10_000)
  })
  if (response.status === 401 || response.status === 403) {
    detachCloudWorkspace(workspaceId)
    await scheduleConversationSearchDrop(dataDir, workspaceId, async () => ({ client })).catch(
      () => {}
    )
    await clearAdmittedPlaintextMarker(dataDir, accountId, workspaceId)
    throw Object.assign(new Error(`native_cloud_token_refused_${response.status}`), {
      status: response.status
    })
  }
  if (!response.ok) throw new Error(`native_cloud_token_http_${response.status}`)
  const parsed = LoroStreamsTokenResponseSchema.parse(await response.json())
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
  workspaceId: string
): Promise<NativeCloudVisibility> {
  const cached = visibilityCache.get(workspaceId)
  if (cached && cached.accountId === accountId && Date.now() < cached.expiresAt) {
    return cached.value
  }
  const deploymentUrl = import.meta.env.VITE_CONVEX_DEPLOY_URL?.trim()
  if (!deploymentUrl) {
    if (cached && cached.accountId === accountId) return cached.value
    const persisted = hydrateVisibility(
      (await readAdmittedPlaintextMarker(dataDir, accountId, workspaceId))?.visibility
    )
    if (persisted) return persisted
    throw new Error('native_cloud_deploy_url_missing')
  }
  try {
    const [token, { ConvexHttpClient }, { api }] = await Promise.all([
      resolveConvexToken(accountId),
      import('convex/browser'),
      import('@lody/cloud-api')
    ])
    const client = new ConvexHttpClient(deploymentUrl, {
      auth: token,
      logger: false,
      fetch: authFetch()
    })
    const [machines, projects, sessionAccess] = await Promise.all([
      client.query(api.machines.listVisibleMachines as never, { workspaceId } as never) as Promise<
        Array<{ machineId: string; ownerUserId: string }>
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
    for (const machine of machines) {
      const id = machine.machineId as MachineId
      visibleMachineIds.add(id)
      if (machine.ownerUserId === accountId) ownedMachineIds.add(id)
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
      visibleProjectKeys,
      readSharedSessions
    }
    visibilityCache.set(workspaceId, {
      accountId,
      value,
      expiresAt: Date.now() + VISIBILITY_CACHE_TTL_MS
    })
    void writeAdmittedPlaintextMarker(dataDir, accountId, workspaceId, value).catch(() => {})
    return value
  } catch (error) {
    if (cached && cached.accountId === accountId) return cached.value
    const persisted = hydrateVisibility(
      (await readAdmittedPlaintextMarker(dataDir, accountId, workspaceId))?.visibility
    )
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
  const identity = getIpcServiceDeps().authService.getCachedSessionIdentity()
  if (!identity.userId) throw denied()
  const accountId = identity.userId
  if (await desktopE2eeHasWorkspaceIdentity(accountId, workspaceId)) throw denied()

  let entry = attached.get(workspaceId)
  if (entry && entry.accountId !== accountId) {
    detachCloudWorkspace(workspaceId)
    entry = undefined
  }
  if (!entry) {
    let initialGrant: NativeCloudStreamsToken | undefined
    try {
      initialGrant = await requestPlaintextStreamsToken(
        connection.dataDir,
        accountId,
        workspaceId,
        connection.client
      )
      const existing = await readAdmittedPlaintextMarker(connection.dataDir, accountId, workspaceId)
      await writeAdmittedPlaintextMarker(
        connection.dataDir,
        accountId,
        workspaceId,
        hydrateVisibility(existing?.visibility)
      ).catch(() => {})
    } catch (error) {
      const status = (error as { status?: number } | null)?.status
      if (status === 401 || status === 403) throw denied()
      const previouslyAdmitted = await readAdmittedPlaintextMarker(
        connection.dataDir,
        accountId,
        workspaceId
      )
      if (!previouslyAdmitted) throw denied()
    }
    let configureFailures = 0
    let firstToken = initialGrant
    const handle = attachNativeCloudWorkspace({
      client: connection.client,
      workspaceId,
      streamsToken: async (rejectedToken) => {
        if (!rejectedToken && firstToken) {
          const grant = firstToken
          firstToken = undefined
          return grant
        }
        return requestPlaintextStreamsToken(
          connection.dataDir,
          accountId,
          workspaceId,
          connection.client,
          rejectedToken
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
    entry = { accountId, handle, dataDir: connection.dataDir, client: connection.client }
    attached.set(workspaceId, entry)
    handle.catch(() => {
      if (attached.get(workspaceId) === entry) attached.delete(workspaceId)
    })
  }
  await entry.handle
  return {
    kind: 'cloud',
    accountId,
    mayWrite: true,
    readWorkspaceVisibility: () =>
      fetchWorkspaceVisibility(connection.dataDir, accountId, workspaceId)
  }
}
