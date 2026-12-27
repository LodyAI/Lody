import { base64ToBytes, bytesToBase64 } from '@lody/shared/local-loro-data-plane'
import { LEGACY_BACKLOG_DONE } from '@lody/shared/native-legacy-backlog'
import { METHOD_CLIENT_EXECUTE, WINDOW_CONNECTION_LOST } from '../../shared/app-server-wire'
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

/** Sent once: when the connection drops mid-request, the page decides what an unknown outcome means. */
const SEND_ONCE = new Set([
  'commit',
  'applyDocPatch',
  'roostAcceptUserTurn',
  'roostReplaceTurn',
  'roostRespondPermission',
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
  if (Array.isArray(value)) return value.map(encodeBytes)
  if (value === null || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, encodeBytes(item)]))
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
  if (Array.isArray(value)) return value.map(decodeBytes)
  if (value === null || typeof value !== 'object') return value
  const encoded = (value as Record<string, unknown>)[BYTES_KEY]
  if (typeof encoded === 'string') return base64ToBytes(encoded)
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, decodeBytes(item)]))
}

/** JSON has no `undefined`, so a chat field arrives as `[value]`, or as `[]` when it is missing. */
function readCells(reply: unknown): unknown {
  const page = reply as { rows: unknown[][][] }
  return { ...page, rows: page.rows.map((cells) => cells.map(([value]) => value)) }
}

const isDisconnect = (error: unknown): boolean =>
  error instanceof BridgePortClosedError ||
  (error instanceof BridgeRpcClientError && error.code === WINDOW_CONNECTION_LOST)

const PERMANENT_REOPEN_RPC_CODES = new Set([
  -32600, // INVALID_REQUEST
  -32601, // METHOD_NOT_FOUND
  -32602, // INVALID_PARAMS
  -32002, // FORBIDDEN
  -32004, // CONFLICT
  -32006, // UNAUTHORIZED
  -32008 // NOT_FOUND
])

const PERMANENT_REOPEN_MESSAGE_RE =
  /\bforbidden\b|account[\s_-]*mismatch|expected[\s_-]*account|signed[\s_-]*in|e2ee[_-]missing[_-]binding|missing[_-]binding|e2ee[_-](?:device[_-]?revoked|pending[_-]?wipe|wiped|not[_-]?member|unauthorized|local[_-]?data[_-]?incompatible|upgrade[_-]?required|invalid[_-]?input)|native_(?:doc_read_denied|doc_write_denied|access_lost)/i

const isPermanentReopenError = (error: unknown): boolean => {
  if (isDisconnect(error)) return false
  if (error instanceof BridgeRpcClientError && PERMANENT_REOPEN_RPC_CODES.has(error.code)) {
    return true
  }
  const message = error instanceof Error ? error.message : String(error ?? '')
  return PERMANENT_REOPEN_MESSAGE_RE.test(message)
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
}): AppServerWorkspace {
  const { client } = options
  const listeners = new Map<string, Set<Listener>>()
  const observations = new Map<string, Observation>()
  const workspaces = new Set<string>()
  const reopening = new Map<string, Promise<void>>()
  const waiting = new Set<() => void>()
  let connected = false
  let connection = 0

  const emit = (channel: string, payload: unknown): void => {
    for (const listener of [...(listeners.get(channel) ?? [])]) listener(payload)
  }

  const disconnected = (): void => {
    connected = false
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
        reject(new Error('app_server_disconnected'))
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

  const call = async (method: string, input: Input): Promise<unknown> => {
    for (;;) {
      await whenConnected()
      if (method !== 'available') await reopening.get(input.workspaceId ?? '')
      const sentOn = connection
      try {
        return await send(method, input)
      } catch (error) {
        if (!isDisconnect(error)) throw error
        if (sentOn === connection) disconnected()
        if (SEND_ONCE.has(method)) throw new Error('app_server_disconnected', { cause: error })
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
    { method, input }: Observation
  ): Promise<void> => {
    // The chat view reloads its page anyway, so it opens its own new observation.
    // RPC response readers re-open from their own tracked offset.
    if (method === 'roostObserve' || method === 'observePlaintextRpcResponse') {
      return lose(observationId, method)
    }
    const { since: _known, ...fresh } = input
    try {
      const reply = await send(method, fresh)
      if (!observations.has(observationId)) return void (await send('release', { observationId }))
      if (method === 'open') {
        emit('update', { observationId, update: { kind: 'snapshot', snapshot: reply } })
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
    } catch (error) {
      if (!isDisconnect(error)) lose(observationId, method)
    }
  }

  const forgetWorkspace = (workspaceId: string): void => {
    if (!workspaceId) return
    workspaces.delete(workspaceId)
    reopening.delete(workspaceId)
    for (const [observationId, obs] of [...observations]) {
      if (obs.input.workspaceId === workspaceId) {
        observations.delete(observationId)
      }
    }
  }

  const reopen = async (workspaceId: string, on: number, opened: () => void): Promise<void> => {
    while (on === connection && workspaces.has(workspaceId)) {
      try {
        await options.beforeReopen?.(workspaceId)
        await send('available', { workspaceId })
        opened()
        const mine = [...observations].filter(
          ([, { input, opened }]) => opened && input.workspaceId === workspaceId
        )
        await Promise.all(mine.map(([id, observation]) => reobserve(id, observation)))
        return
      } catch (error) {
        // Calls made meanwhile go ahead and report the workspace's own error.
        opened()
        if (isDisconnect(error)) return
        if (isPermanentReopenError(error)) {
          forgetWorkspace(workspaceId)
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
        const reply = await call(method, method === 'commit' ? withClearedFields(input) : input)
        if (method === 'available' && input.workspaceId) workspaces.add(input.workspaceId)
        observation.opened = true
        if (observationId && observations.get(observationId) !== observation) {
          await send('release', { observationId }).catch(() => {})
        }
        return method === 'readDocListFields' ? readCells(reply) : reply
      } catch (error) {
        if (observationId) observations.delete(observationId)
        const message = String((error as Error | undefined)?.message ?? error)
        if (method.startsWith('roost') && message === 'app_server_disconnected') {
          throw new Error(`native_roost_transport_unavailable: ${message}`, { cause: error })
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
