import type { IpcRenderer, IpcRendererEvent } from 'electron'
import {
  APP_SERVER_BRIDGE_ACQUIRE_CHANNEL,
  APP_SERVER_BRIDGE_PORT_CHANNEL,
  APP_SERVER_BRIDGE_REISSUE_CHANNEL
} from '@lody/shared/app-server-wire'

export interface PreloadBridgeTargetWindow {
  postMessage(message: unknown, targetOrigin: string, transfer?: readonly unknown[]): void
}

/**
 * Arms `ipcRenderer.on` synchronously before sending the acquire request
 * (electron#27024), unregisters immediately on nonce match, and forwards
 * `port1` into the Main World via `window.postMessage`.
 */
export function acquireBridgePortWithIpc(
  ipc: Pick<IpcRenderer, 'on' | 'removeListener' | 'send'>,
  targetWindow: PreloadBridgeTargetWindow,
  nonce: string
): void {
  if (typeof nonce !== 'string' || nonce.length === 0 || nonce.length > 128) {
    throw new Error('Invalid bridge port nonce')
  }
  const onPort = (event: IpcRendererEvent, responseNonce: unknown): void => {
    if (responseNonce !== nonce) return
    ipc.removeListener(APP_SERVER_BRIDGE_PORT_CHANNEL, onPort)
    const ports = (event as unknown as { ports?: readonly unknown[] }).ports ?? []
    if (ports.length > 0) {
      targetWindow.postMessage(nonce, '*', [...ports])
    }
  }
  ipc.on(APP_SERVER_BRIDGE_PORT_CHANNEL, onPort)
  ipc.send(APP_SERVER_BRIDGE_ACQUIRE_CHANNEL, nonce)
}

/** Forwards Main-pushed replacement `MessagePort` instances after a bridge reconnect. */
export function subscribeBridgePortReissue(
  ipc: Pick<IpcRenderer, 'on' | 'removeListener'>,
  targetWindow: PreloadBridgeTargetWindow
): () => void {
  const onReissue = (event: IpcRendererEvent, responseNonce: unknown): void => {
    if (typeof responseNonce !== 'string' || responseNonce.length === 0) return
    const ports = (event as unknown as { ports?: readonly unknown[] }).ports ?? []
    if (ports.length > 0) {
      targetWindow.postMessage(
        { type: APP_SERVER_BRIDGE_REISSUE_CHANNEL, nonce: responseNonce },
        '*',
        [...ports]
      )
    }
  }
  ipc.on(APP_SERVER_BRIDGE_REISSUE_CHANNEL, onReissue)
  return () => ipc.removeListener(APP_SERVER_BRIDGE_REISSUE_CHANNEL, onReissue)
}
