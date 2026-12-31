import { ipcRenderer } from 'electron'
import {
  IPC_PUSH_CHANNELS,
  NATIVE_WORKSPACE_META_IPC_ARGUMENT,
  isIpcPushChannel,
  isIpcSendChannel
} from '@lody/shared/electron-ipc'
import {
  isClientLossProbeChannel,
  isIpcInvokeChannel,
  isNextIpcInvokeChannel
} from './ipc-invoke-policy'
import { acquireBridgePortWithIpc, subscribeBridgePortReissue } from './app-server-bridge'

const nativeWorkspaceMeta = process.argv.includes(NATIVE_WORKSPACE_META_IPC_ARGUMENT)

declare const __LODY_NEXT_BUILD__: boolean
declare const __LODY_NEXT_CLOUD_BUILD__: boolean
const next = typeof __LODY_NEXT_BUILD__ !== 'undefined' && __LODY_NEXT_BUILD__ === true
const nextCloud =
  typeof __LODY_NEXT_CLOUD_BUILD__ !== 'undefined' && __LODY_NEXT_CLOUD_BUILD__ === true
// Isolated-world event identity cannot be supplied by the renderer. A real
// keyboard activation of a native button dispatches the same trusted click.
let projectClick: WeakRef<MouseEvent> | undefined
if (next && !nextCloud && process.contextIsolated) {
  window.addEventListener(
    'click',
    (event) => {
      projectClick = event.isTrusted && event.button === 0 ? new WeakRef(event) : undefined
    },
    true
  )
}

const NEXT_CLOUD_LOGIN_PHASES = new Set(['idle', 'waiting', 'exchanging', 'authenticated', 'error'])
const NEXT_CLOUD_LOGIN_ERRORS = new Set([
  'browser_open_failed',
  'authorization_expired',
  'exchange_failed',
  'exchange_certificate_failed',
  'exchange_rejected',
  'exchange_timeout',
  'secure_storage_unavailable',
  'restart_required'
])

function projectNextCloudLoginState(
  payload: unknown
): { revision: number; phase: string; error: string | null } | null {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return null
  }
  const { revision, phase, error: rawError } = payload as Record<string, unknown>
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) {
    return null
  }
  if (typeof phase !== 'string' || !NEXT_CLOUD_LOGIN_PHASES.has(phase)) {
    return null
  }
  let error: string | null = null
  if (rawError !== null && rawError !== undefined) {
    error =
      typeof rawError === 'string' && NEXT_CLOUD_LOGIN_ERRORS.has(rawError)
        ? rawError
        : 'exchange_failed'
  }
  return { revision, phase, error }
}

const pendingDeepLinks: unknown[] = []
const deepLinkHandlers = new Set<(payload: unknown) => void>()
const visibilityHandlers = new Set<(payload: unknown) => void>()
let latestVisibility: { revision: number; visible: boolean } | undefined
const NEXT_TARGET_ID = /^[a-zA-Z0-9_-]{1,128}$/
const sessionTargetHandlers = new Set<(payload: unknown) => void>()
let pendingSessionTarget: { workspaceId: string | null; sessionId: string } | undefined

function parseNextSessionTarget(
  payload: unknown
): { workspaceId: string | null; sessionId: string } | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null
  const keys = Object.keys(payload)
  if (keys.length !== 2 || !keys.includes('workspaceId') || !keys.includes('sessionId')) {
    return null
  }
  const { workspaceId, sessionId } = payload as Record<string, unknown>
  if (typeof sessionId !== 'string' || !NEXT_TARGET_ID.test(sessionId)) return null
  if (
    workspaceId !== null &&
    (typeof workspaceId !== 'string' || !NEXT_TARGET_ID.test(workspaceId))
  ) {
    return null
  }
  return { workspaceId, sessionId }
}

if (next) {
  // Subscribe before dom-ready. A late component gets the latest snapshot
  // synchronously, even when a show/hide arrived before the initial state.
  ipcRenderer.on(IPC_PUSH_CHANNELS.appWindowVisible, (_event, payload: unknown) => {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return
    const { revision, visible } = payload as Record<string, unknown>
    if (
      typeof revision !== 'number' ||
      !Number.isSafeInteger(revision) ||
      revision <= (latestVisibility?.revision ?? 0) ||
      typeof visible !== 'boolean'
    )
      return
    latestVisibility = { revision, visible }
    for (const handler of visibilityHandlers) handler({ ...latestVisibility })
  })
  if (!nextCloud) {
    ipcRenderer.on(IPC_PUSH_CHANNELS.appNextSessionTarget, (_event, payload: unknown) => {
      const target = parseNextSessionTarget(payload)
      if (!target) return
      if (sessionTargetHandlers.size === 0) {
        pendingSessionTarget = target
        return
      }
      for (const handler of sessionTargetHandlers) handler({ ...target })
    })
  }
} else {
  ipcRenderer.on(IPC_PUSH_CHANNELS.appDeepLink, (_event, url: unknown) => {
    if (deepLinkHandlers.size === 0) {
      pendingDeepLinks.push(url)
      return
    }
    for (const handler of deepLinkHandlers) {
      handler(url)
    }
  })
}

export const ipcBridge = {
  nativeWorkspaceMeta: next ? false : nativeWorkspaceMeta,
  invoke: async (channel: string, ...args: unknown[]) => {
    if (typeof channel !== 'string') throw new Error('Blocked IPC invoke')
    if (next) {
      if (!isNextIpcInvokeChannel(channel, nextCloud)) {
        throw new Error(`Blocked IPC invoke: ${channel}`)
      }
      if (channel === 'localProjects.chooseNextDirectory') {
        const click = projectClick?.deref()
        projectClick = undefined
        if (!click || click.eventPhase === 0 || args.length !== 0) {
          throw new Error('project_selection_unavailable')
        }
      }
      return await ipcRenderer.invoke(channel, ...args)
    }
    if (channel === 'localProjects.chooseNextDirectory') {
      throw new Error('project_selection_unavailable')
    }
    if (
      (channel.startsWith('nativeWorkspaceMeta.') && !nativeWorkspaceMeta) ||
      (!isIpcInvokeChannel(channel) && !isClientLossProbeChannel(channel))
    ) {
      throw new Error(`Blocked IPC invoke: ${channel}`)
    }
    return await ipcRenderer.invoke(channel, ...args)
  },
  on: (channel: string, listener: (payload: unknown) => void) => {
    if (next) {
      if (channel === IPC_PUSH_CHANNELS.appWindowVisible) {
        visibilityHandlers.add(listener)
        if (latestVisibility) listener({ ...latestVisibility })
        return () => {
          visibilityHandlers.delete(listener)
        }
      }
      if (channel === IPC_PUSH_CHANNELS.appNextSessionTarget) {
        if (nextCloud) {
          throw new Error(`Blocked IPC on: ${channel}`)
        }
        sessionTargetHandlers.add(listener)
        const pending = pendingSessionTarget
        pendingSessionTarget = undefined
        if (pending) listener({ ...pending })
        return () => {
          sessionTargetHandlers.delete(listener)
        }
      }
      if (!nextCloud || channel !== IPC_PUSH_CHANNELS.authLoginState) {
        throw new Error(`Blocked IPC on: ${channel}`)
      }
      const handler = (_event: unknown, payload: unknown) => {
        const projected = projectNextCloudLoginState(payload)
        if (projected) listener(projected)
      }
      ipcRenderer.on(channel, handler)
      return () => ipcRenderer.removeListener(channel, handler)
    }
    if (
      channel === IPC_PUSH_CHANNELS.appWindowVisible ||
      channel === IPC_PUSH_CHANNELS.appNextSessionTarget ||
      !isIpcPushChannel(channel)
    ) {
      throw new Error(`Blocked IPC on: ${channel}`)
    }
    if (channel === IPC_PUSH_CHANNELS.appDeepLink) {
      deepLinkHandlers.add(listener)
      while (pendingDeepLinks.length > 0) {
        const pending = pendingDeepLinks.shift()
        if (pending !== undefined) listener(pending)
      }
      return () => {
        deepLinkHandlers.delete(listener)
      }
    }
    const handler = (_event: unknown, payload: unknown) => listener(payload)
    ipcRenderer.on(channel, handler)
    return () => ipcRenderer.removeListener(channel, handler)
  },
  send: (channel: string, payload?: unknown) => {
    if (next) {
      throw new Error(`Blocked IPC send: ${channel}`)
    }
    if (!isIpcSendChannel(channel) && !isClientLossProbeChannel(channel)) {
      throw new Error(`Blocked IPC send: ${channel}`)
    }
    ipcRenderer.send(channel, payload)
  },
  acquireBridgePort: (nonce: string) => {
    acquireBridgePortWithIpc(ipcRenderer, window, nonce)
  },
  subscribeBridgePortReissue: () => {
    return subscribeBridgePortReissue(ipcRenderer, window)
  }
}
