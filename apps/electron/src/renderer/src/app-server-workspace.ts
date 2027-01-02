import { base64ToBytes, bytesToBase64 } from '@lody/shared/local-loro-data-plane'
import { LEGACY_BACKLOG_DONE } from '@lody/shared/native-legacy-backlog'
import {
  JSONRPC_ERROR_CODES,
  METHOD_CLIENT_EXECUTE,
  WINDOW_CONNECTION_LOST
} from '@lody/shared/app-server-wire'
import {
  BridgePortClosedError,
  BridgeRpcClientError,
  type AppServerBridgeClient
} from './app-server-bridge-client'

export const WORKSPACE_CHANNEL_PREFIX = 'nativeWorkspaceMeta.'
/** The page's other replay, of old chat history (`native-roost-legacy-backlog.ts`). */
const LEGACY_ROOST_BACKLOG_DONE = 'roost-replica-done'
const COMMAND_NAMESPACE = 'desktopWorkspace'
const EVENT_METHOD = 'desktop-workspace/event'
const BYTES_KEY = '$bytes'
const CONNECT_TIMEOUT_MS = 30_000
const REQUEST_TIMEOUT_MS = 60_000
const REOPEN_RETRY_MS = 2_000
const BUSY_RETRY_DELAYS_MS = [50, 100, 200, 400] as const
const REOBSERVE_CONCURRENCY = 16

class AppServerDisconnectedError extends Error {
  readonly code = 'app_server_disconnected' as const

  constructor(options?: { cause?: unknown }) {
    super('app_server_disconnected', options)
    this.name = 'AppServerDisconnectedError'
  }
}

/** Sent once: when the connection drops mid-request, the page decides what an unknown outcome means. */
const SEND_ONCE = new Set([
  'commit',
  'applyDocPatch',
  'roostAcceptUserTurn',
  'roostReplaceTurn',
  'roostRespondPermission',
  'roostApplyHistoryAction',
  'sendEncryptedDispatch',
  'sendEncryptedFeatureRpc',
  'appendPlaintextRpcRequest'
])

/** What each observation is told when it cannot continue: reopen, or read again. */
const LOST_EVENTS: Record<string, { channel: string; body: Record<string, unknown> }> = {
  open: { channel: 'update', body: {} },
  openFlockDoc: { channel: 'flock', body: { event: { kind: 'invalidated' } } },
  openDoc: { channel: 'doc', body: { event: { kind: 'invalidated' } } },
  observeDocPaths: { channel: 'docPaths', body: { event: { kind: 'reset' } } },
  observeFileIndex: { channel: 'fileIndex', body: { event: { kind: 'invalidated' } } },
  roostObserve: { channel: 'roost', body: { invalidated: true } },
  observeEphemeral: { channel: 'ephemeral', body: { event: { kind: 'invalidated' } } },
  observePlaintextRpcResponse: { channel: 'rpc', body: { event: { kind: 'invalidated' } } }
}

/** Rust mode starts from the cloud, so this window's older stores have nothing to hand over. */
const NO_OLD_DATA: Record<string, unknown> = {
  needsLegacy: false,
  needsLegacyDoc: false,
  beginLegacyBacklog: [LEGACY_BACKLOG_DONE, LEGACY_ROOST_BACKLOG_DONE],
  settleLegacyBacklog: undefined,
  endLegacyBacklog: undefined,
  readShortcutHandoff: null
}

type Input = Record<string, unknown> & { workspaceId?: string; observationId?: string }
type Listener = (payload: unknown) => void
interface Observation {
  readonly method: string
  readonly input: Input
  /** False until the first reply, while its own call still retries. */
  opened: boolean
}

export interface AppServerWorkspace {
  /** Serves one `nativeWorkspaceMeta.*` call. */
  invoke(channel: string, input: unknown): Promise<unknown>
  on(channel: string, listener: Listener): () => void
  /** Stops reopen retries and forgets tracked observations for a closed workspace. */
  forgetWorkspace(workspaceId: string): void
  /** Resolves once this window has a working connection, or rejects after a while without one. */
  whenConnected(): Promise<void>
}

export function encodeBytes(value: unknown): unknown {
  if (value instanceof Uint8Array) return { [BYTES_KEY]: bytesToBase64(value) }
  if (Array.isArray(value)) {
    let copy: unknown[] | null = null
    for (let i = 0; i < value.length; i += 1) {
      const item = value[i]
      const next = encodeBytes(item)
      if (next !== item) {
        if (copy === null) copy = value.slice()
        copy[i] = next
      }
    }
    return copy ?? value
  }
  if (value === null || typeof value !== 'object') return value
  const record = value as Record<string, unknown>
  let copy: Record<string, unknown> | null = null
  for (const key in record) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) continue
    const item = record[key]
    const next = encodeBytes(item)
    if (next !== item) {
      if (copy === null) copy = { ...record }
      copy[key] = next
    }
  }
  return copy ?? value
}

/** JSON has no `undefined`, which means "remove this field" here, so those fields are named. */
function withClearedFields(input: Input): Input {
  const command = input.command as { kind: string; patch?: Record<string, unknown> }
  if (command.kind !== 'upsert-doc') return input
  const patch = command.patch ?? {}
  const clear = Object.keys(patch).filter((field) => patch[field] === undefined)
  return { ...input, command: { ...command, clear } }
}

export function decodeBytes(value: unknown): unknown {
  if (Array.isArray(value)) {
    let copy: unknown[] | null = null
    for (let i = 0; i < value.length; i += 1) {
      const item = value[i]
      const next = decodeBytes(item)
      if (next !== item) {
        if (copy === null) copy = value.slice()
        copy[i] = next
      }
    }
    return copy ?? value
  }
  if (value === null || typeof value !== 'object') return value
  const record = value as Record<string, unknown>
  const encoded = record[BYTES_KEY]
  if (typeof encoded === 'string') return base64ToBytes(encoded)
  let copy: Record<string, unknown> | null = null
  for (const key in record) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) continue
    const item = record[key]
    const next = decodeBytes(item)
    if (next !== item) {
      if (copy === null) copy = { ...record }
      copy[key] = next
    }
  }
  return copy ?? value
}

/** JSON has no `undefined`, so a chat field arrives as `[value]`, or as `[]` when it is missing. */
function readCells(reply: unknown): unknown {
  const page = reply as { rows: unknown[][][] }
  return { ...page, rows: page.rows.map((cells) => cells.map(([value]) => value)) }
}

const isDisconnect = (error: unknown): boolean =>
  error instanceof BridgePortClosedError ||
  (error instanceof BridgeRpcClientError && error.code === WINDOW_CONNECTION_LOST)

/**
 * Classifies `-32001 BUSY` errors for retry safety.
 * Pre-execution semaphore rejections from `router.rs` carry
 * `{ code: 'busy', retryable: true, maxInFlight: <number> }` and are safe to retry even for
 * `SEND_ONCE` mutations. All other `-32001 BUSY` errors (such as post-execution `OutboundQueue`
 * overload) are only retried for non-`SEND_ONCE` methods.
 */
export function isRetryableBusyError(method: string, error: unknown): boolean {
  if (!(error instanceof BridgeRpcClientError) || error.code !== JSONRPC_ERROR_CODES.BUSY) {
    return false
  }
  const data = error.data
  if (
    data !== null &&
    typeof data === 'object' &&
    !Array.isArray(data) &&
    (data as Record<string, unknown>).code === 'busy' &&
    (data as Record<string, unknown>).retryable === true &&
    typeof (data as Record<string, unknown>).maxInFlight === 'number'
  ) {
    return true
  }
  return !SEND_ONCE.has(method)
}

/** Canonical reasons that mean access for this account or device is permanently gone. */
const PERMANENT_REOPEN_REASON_RE =
  /\b(?:e2ee[_-])?account[_-]mismatch\b|\b(?:e2ee[_-])?(?:device[_-]revoked|member[_-]removed)\b|\brevoked:|\b(?:e2ee[_-])?pending[_-]wipe(?::|_active\b|\b)|\b(?:e2ee[_-])?wiped\b|\b(?:(?:e2ee|unauthorized)[_-])?(?:machine[_-])?not(?:[_-]a)?[_-]member\b|\bnot a member\b/i

const isPermanentReopenError = (error: unknown): boolean => {
  if (isDisconnect(error)) return false
  const message = error instanceof Error ? error.message : String(error ?? '')
  return PERMANENT_REOPEN_REASON_RE.test(message)
}

/**
 * The workspace data a page shows and edits, served by `lody-app-server` over this window's own
 * connection. Electron Main is not involved. After a reconnect every open workspace and
 * observation is opened again under the same id, so the page only sees a new snapshot.
 */
export function createAppServerWorkspace(options: {
  readonly client: Pick<
    AppServerBridgeClient,
    'request' | 'onReady' | 'onFenceUpdated' | 'onNotification'
  >
  /** Runs before a workspace opens on a new connection, to unlock an encrypted one. */
  readonly beforeReopen?: (workspaceId: string) => Promise<void>
  /** Optional delay hook for deterministic backoff testing. */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  /** Optional override for `-32001 BUSY` exponential backoff schedule in ms. */
  readonly busyRetryDelayMs?: readonly number[]
}): AppServerWorkspace {
  const { client } = options
  const busyRetryDelays = options.busyRetryDelayMs ?? BUSY_RETRY_DELAYS_MS
  const listeners = new Map<string, Set<Listener>>()
  const observations = new Map<string, Observation>()
  const workspaces = new Set<string>()
  const reopening = new Map<string, Promise<void>>()
  const waiting = new Set<() => void>()
  type BackoffAbortReason = 'disconnect' | 'forgotten'
  interface ActiveBackoff {
    readonly workspaceId?: string
    readonly observation?: Observation
    readonly connectionEpoch: number
    readonly cancel: (reason: BackoffAbortReason) => void
  }
  const activeBackoffs = new Set<ActiveBackoff>()
  let connected = false
  let connection = 0

  const cancelBackoffs = (
    predicate: (entry: ActiveBackoff) => boolean,
    reason: BackoffAbortReason
  ): void => {
    for (const entry of [...activeBackoffs]) {
      if (!predicate(entry)) continue
      activeBackoffs.delete(entry)
      entry.cancel(reason)
    }
  }

  const sleepForBusyRetry = (
    ms: number,
    meta: { workspaceId?: string; observation?: Observation; connectionEpoch: number }
  ): Promise<BackoffAbortReason | 'elapsed'> =>
    new Promise((resolve) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | null = null
      const controller = new AbortController()
      const finish = (outcome: BackoffAbortReason | 'elapsed'): void => {
        if (settled) return
        settled = true
        if (timer !== null) clearTimeout(timer)
        activeBackoffs.delete(entry)
        resolve(outcome)
      }
      const entry: ActiveBackoff = {
        ...meta,
        cancel: (reason) => {
          controller.abort()
          finish(reason)
        }
      }
      activeBackoffs.add(entry)
      if (options.sleep) {
        options.sleep(ms, controller.signal).then(
          () => finish(controller.signal.aborted ? 'disconnect' : 'elapsed'),
          () => finish('disconnect')
        )
      } else {
        timer = setTimeout(() => finish('elapsed'), ms)
      }
    })

  const emit = (channel: string, payload: unknown): void => {
    for (const listener of [...(listeners.get(channel) ?? [])]) listener(payload)
  }

  const disconnected = (): void => {
    connected = false
    cancelBackoffs(() => true, 'disconnect')
  }

  const whenConnected = async (): Promise<void> => {
    if (connected) return
    await new Promise<void>((resolve, reject) => {
      const done = (): void => {
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(() => {
        waiting.delete(done)
        reject(new AppServerDisconnectedError())
      }, CONNECT_TIMEOUT_MS)
      waiting.add(done)
    })
  }

  const send = async (method: string, input: Input): Promise<unknown> => {
    const wait = typeof input.timeoutMs === 'number' ? input.timeoutMs : 0
    const result = await client.request<{ reply?: { data?: unknown } }>(
      METHOD_CLIENT_EXECUTE,
      {
        command: {
          domain: 'extended',
          namespace: COMMAND_NAMESPACE,
          action: method,
          schema_version: 1,
          payload: encodeBytes(input)
        }
      },
      REQUEST_TIMEOUT_MS + wait
    )
    return decodeBytes(result?.reply?.data)
  }

  const call = async (
    method: string,
    input: Input,
    observation?: Observation
  ): Promise<unknown> => {
    let busyAttempt = 0
    let lastConnection = -1
    for (;;) {
      await whenConnected()
      if (method !== 'available') await reopening.get(input.workspaceId ?? '')
      const sentOn = connection
      if (sentOn !== lastConnection) {
        lastConnection = sentOn
        busyAttempt = 0
      }
      try {
        return await send(method, input)
      } catch (error) {
        if (isDisconnect(error)) {
          if (sentOn === connection) disconnected()
          if (SEND_ONCE.has(method)) throw new AppServerDisconnectedError({ cause: error })
          continue
        }
        if (isRetryableBusyError(method, error) && busyAttempt < busyRetryDelays.length) {
          if (sentOn !== connection || !connected) {
            if (SEND_ONCE.has(method)) throw new AppServerDisconnectedError({ cause: error })
            continue
          }
          if (
            observation &&
            input.observationId &&
            observations.get(input.observationId) !== observation
          ) {
            throw error
          }
          const delayMs = busyRetryDelays[busyAttempt]!
          busyAttempt += 1
          const outcome = await sleepForBusyRetry(delayMs, {
            workspaceId: input.workspaceId,
            observation,
            connectionEpoch: sentOn
          })
          if (outcome === 'disconnect' || sentOn !== connection || !connected) {
            if (SEND_ONCE.has(method)) throw new AppServerDisconnectedError({ cause: error })
            continue
          }
          if (outcome === 'forgotten') {
            throw error
          }
          continue
        }
        throw error
      }
    }
  }

  const lose = (observationId: string, method: string): void => {
    observations.delete(observationId)
    const lost = LOST_EVENTS[method]
    if (lost && method !== 'open') emit(lost.channel, { observationId, ...lost.body })
  }

  const reobserve = async (
    observationId: string,
    observation: Observation,
    on: number
  ): Promise<void> => {
    const { method, input } = observation
    // The chat view reloads its page anyway, so it opens its own new observation.
    // RPC response readers re-open from their own tracked offset.
    if (method === 'roostObserve' || method === 'observePlaintextRpcResponse') {
      return lose(observationId, method)
    }
    const { since: _known, ...fresh } = input
    let busyAttempt = 0
    for (;;) {
      if (on !== connection || observations.get(observationId) !== observation) return
      try {
        const reply = await send(method, fresh)
        if (observations.get(observationId) !== observation) {
          await send('release', { observationId }).catch(() => {})
          return
        }
        if (method === 'open') {
          emit('update', {
            observationId,
            update: { kind: 'snapshot', snapshot: reply, by: 'live' }
          })
        } else if (method === 'observeDocPaths') {
          emit('docPaths', { observationId, event: { kind: 'reset' } })
        } else if (method === 'observeEphemeral') {
          const snapshot = (reply ?? {}) as { entries?: unknown; syncState?: unknown }
          emit('ephemeral', {
            observationId,
            event: {
              kind: 'entries',
              entries: snapshot.entries ?? {},
              syncState: snapshot.syncState ?? 'connecting'
            }
          })
        }
        return
      } catch (error) {
        if (isDisconnect(error)) return
        if (isRetryableBusyError(method, error) && busyAttempt < busyRetryDelays.length) {
          if (on !== connection || !connected || observations.get(observationId) !== observation) {
            return
          }
          const delayMs = busyRetryDelays[busyAttempt]!
          busyAttempt += 1
          const outcome = await sleepForBusyRetry(delayMs, {
            workspaceId: input.workspaceId,
            observation,
            connectionEpoch: on
          })
          if (outcome !== 'elapsed') return
          continue
        }
        if (on !== connection || observations.get(observationId) !== observation) return
        lose(observationId, method)
        return
      }
    }
  }

  const dropWorkspace = (workspaceId: string, emitLost: boolean): void => {
    if (!workspaceId) return
    workspaces.delete(workspaceId)
    reopening.delete(workspaceId)
    cancelBackoffs((entry) => entry.workspaceId === workspaceId, 'forgotten')
    for (const [observationId, obs] of [...observations]) {
      if (obs.input.workspaceId !== workspaceId) continue
      if (emitLost) {
        lose(observationId, obs.method)
      } else {
        observations.delete(observationId)
      }
    }
  }

  const forgetWorkspace = (workspaceId: string): void => dropWorkspace(workspaceId, false)

  const reopen = async (workspaceId: string, on: number, opened: () => void): Promise<void> => {
    while (on === connection && workspaces.has(workspaceId)) {
      try {
        await options.beforeReopen?.(workspaceId)
        await send('available', { workspaceId })
        opened()
        const mine = [...observations].filter(
          ([, { input, opened }]) => opened && input.workspaceId === workspaceId
        )
        let nextIndex = 0
        const workers = Math.min(REOBSERVE_CONCURRENCY, mine.length)
        await Promise.all(
          Array.from({ length: workers }, async () => {
            while (on === connection && workspaces.has(workspaceId)) {
              const index = nextIndex
              nextIndex += 1
              if (index >= mine.length) return
              const [id, observation] = mine[index]!
              await reobserve(id, observation, on)
            }
          })
        )
        return
      } catch (error) {
        // Calls made meanwhile go ahead and report the workspace's own error.
        opened()
        if (isDisconnect(error)) return
        if (isPermanentReopenError(error)) {
          dropWorkspace(workspaceId, true)
          return
        }
        await new Promise((resolve) => setTimeout(resolve, REOPEN_RETRY_MS))
      }
    }
  }

  client.onFenceUpdated(disconnected)
  client.onReady(() => {
    connection += 1
    const on = connection
    cancelBackoffs((entry) => entry.connectionEpoch !== on, 'disconnect')
    for (const workspaceId of workspaces) {
      reopening.set(workspaceId, new Promise((opened) => void reopen(workspaceId, on, opened)))
    }
    connected = true
    for (const resume of [...waiting]) {
      waiting.delete(resume)
      resume()
    }
  })
  client.onNotification(({ method, params }) => {
    if (method !== EVENT_METHOD) return
    const { channel, payload } = params as { channel: string; payload: unknown }
    if (channel === 'e2ee') return
    emit(channel, decodeBytes(payload))
  })

  return {
    forgetWorkspace,
    whenConnected,
    async invoke(channel, rawInput) {
      const method = channel.slice(WORKSPACE_CHANNEL_PREFIX.length)
      const input = (rawInput ?? {}) as Input
      if (method in NO_OLD_DATA) return NO_OLD_DATA[method]
      if (method === 'release') {
        const released = input.observationId ? observations.get(input.observationId) : undefined
        if (input.observationId) observations.delete(input.observationId)
        if (released) cancelBackoffs((entry) => entry.observation === released, 'forgotten')
        if (released?.method === 'open' && released.input.workspaceId) {
          const wsId = released.input.workspaceId
          const stillObserved = [...observations.values()].some(
            (obs) => obs.input.workspaceId === wsId
          )
          if (!stillObserved) {
            workspaces.delete(wsId)
            reopening.delete(wsId)
          }
        }
        if (connected) await send(method, input).catch(() => {})
        return undefined
      }
      const observationId = method in LOST_EVENTS ? input.observationId : undefined
      const observation: Observation = { method, input, opened: false }
      if (observationId) observations.set(observationId, observation)
      try {
        const reply = await call(
          method,
          method === 'commit' ? withClearedFields(input) : input,
          observationId ? observation : undefined
        )
        if (method === 'available' && input.workspaceId) workspaces.add(input.workspaceId)
        observation.opened = true
        if (observationId && observations.get(observationId) !== observation) {
          await send('release', { observationId }).catch(() => {})
        }
        return method === 'readDocListFields' ? readCells(reply) : reply
      } catch (error) {
        if (observationId && observations.get(observationId) === observation) {
          observations.delete(observationId)
        }
        if (method.startsWith('roost') && error instanceof AppServerDisconnectedError) {
          throw new Error(`native_roost_transport_unavailable: ${error.message}`, { cause: error })
        }
        throw error
      }
    },
    on(channel, listener) {
      const name = channel.slice(WORKSPACE_CHANNEL_PREFIX.length)
      const set = listeners.get(name) ?? new Set()
      listeners.set(name, set.add(listener))
      return () => void set.delete(listener)
    }
  }
}
