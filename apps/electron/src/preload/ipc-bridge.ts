import { ipcRenderer } from 'electron'
import {
  IPC_PUSH_CHANNELS,
  IPC_SEND_CHANNELS,
  NATIVE_WORKSPACE_META_IPC_ARGUMENT,
  isIpcPushChannel,
  isIpcSendChannel
} from '@lody/shared/electron-ipc'
import { isClientLossProbeChannel, isIpcInvokeChannel } from './ipc-invoke-policy'
import { acquireBridgePortWithIpc, subscribeBridgePortReissue } from './app-server-bridge'

const nativeWorkspaceMeta = process.argv.includes(NATIVE_WORKSPACE_META_IPC_ARGUMENT)

declare const __LODY_NEXT_BUILD__: boolean
const next = typeof __LODY_NEXT_BUILD__ !== 'undefined' && __LODY_NEXT_BUILD__ === true
// Isolated-world event identity cannot be supplied by the renderer. A real
// keyboard activation of a native button dispatches the same trusted click.
let projectClick: WeakRef<MouseEvent> | undefined
if (next && process.contextIsolated) {
  window.addEventListener(
    'click',
    (event) => {
      projectClick = event.isTrusted && event.button === 0 ? new WeakRef(event) : undefined
    },
    true
  )
}

const pendingDeepLinks: unknown[] = []
const deepLinkHandlers = new Set<(payload: unknown) => void>()

ipcRenderer.on(IPC_PUSH_CHANNELS.appDeepLink, (_event, url: unknown) => {
  if (deepLinkHandlers.size === 0) {
    pendingDeepLinks.push(url)
    return
  }
  for (const handler of deepLinkHandlers) {
    handler(url)
  }
})

export const ipcBridge = {
  nativeWorkspaceMeta,
  invoke: async (channel: string, ...args: unknown[]) => {
    if (typeof channel !== 'string') throw new Error('Blocked IPC invoke')
    if (channel === 'localProjects.chooseNextDirectory') {
      const click = projectClick?.deref()
      projectClick = undefined
      if (!click || click.eventPhase === 0 || args.length !== 0) {
        throw new Error('project_selection_unavailable')
      }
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
    if (!isIpcPushChannel(channel)) {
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
    if (
      next &&
      (channel === IPC_SEND_CHANNELS.loroSend || channel === IPC_SEND_CHANNELS.loroSubscribe)
    ) {
      throw new Error('Blocked IPC send')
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
