import type { IpcRenderer, IpcRendererEvent } from 'electron'
import {
  APP_SERVER_BRIDGE_ACQUIRE_CHANNEL,
  APP_SERVER_BRIDGE_PORT_CHANNEL,
  APP_SERVER_BRIDGE_REISSUE_CHANNEL
} from '@lody/shared/app-server-wire'

export interface PreloadBridgeTargetWindow {
  postMessage(message: unknown, targetOrigin: string, transfer?: readonly unknown[]): void
}

function parseBridgeAcquireRejection(
  payload: unknown,
  expectedNonce: string
): { reason: string } | null {
  if (!payload || typeof payload !== 'object') return null
  const record = payload as { nonce?: unknown; ok?: unknown; reason?: unknown }
  if (record.nonce !== expectedNonce || record.ok !== false) return null
  return {
    reason:
      typeof record.reason === 'string' && record.reason.length > 0
        ? record.reason
        : 'bridge_acquire_rejected'
  }
}

/**
 * Arms `ipcRenderer.on` synchronously before sending the acquire request
 * (electron#27024), unregisters immediately on nonce match or port-less
 * rejection, and forwards `port1` (or the rejection signal) into the Main
 * World via `window.postMessage`.
 */
export function acquireBridgePortWithIpc(
  ipc: Pick<IpcRenderer, 'on' | 'removeListener' | 'send'>,
  targetWindow: PreloadBridgeTargetWindow,
  nonce: string
): void {
  if (typeof nonce !== 'string' || nonce.length === 0 || nonce.length > 128) {
    throw new Error('Invalid bridge port nonce')
  }
  const onPort = (event: IpcRendererEvent, payload: unknown): void => {
    const ports = (event as unknown as { ports?: readonly unknown[] }).ports ?? []
    if (payload === nonce) {
      ipc.removeListener(APP_SERVER_BRIDGE_PORT_CHANNEL, onPort)
      if (ports.length > 0) {
        targetWindow.postMessage(nonce, '*', [...ports])
      } else {
        targetWindow.postMessage(
          {
            type: APP_SERVER_BRIDGE_PORT_CHANNEL,
            nonce,
            ok: false,
            reason: 'missing_port'
          },
          '*'
        )
      }
      return
    }
    const rejection = parseBridgeAcquireRejection(payload, nonce)
    if (!rejection) return
    ipc.removeListener(APP_SERVER_BRIDGE_PORT_CHANNEL, onPort)
    targetWindow.postMessage(
      {
        type: APP_SERVER_BRIDGE_PORT_CHANNEL,
        nonce,
        ok: false,
        reason: rejection.reason
      },
      '*'
    )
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
