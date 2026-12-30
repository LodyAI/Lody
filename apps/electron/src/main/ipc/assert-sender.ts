import { BrowserWindow, type IpcMainInvokeEvent, type IpcMainEvent } from 'electron'
import { isTrustedProductRendererUrl } from './product-renderer-url'
import { productWindows } from '../window-state'

declare const __LODY_NEXT_BUILD__: boolean
const next = typeof __LODY_NEXT_BUILD__ !== 'undefined' && __LODY_NEXT_BUILD__ === true

export function assertProductWindowSender(
  event: IpcMainInvokeEvent | IpcMainEvent,
  channel?: string
): void {
  const mainWindow = BrowserWindow.fromWebContents(event.sender)
  const registered = mainWindow && productWindows.has(mainWindow)
  // Legacy project control accepts paths, both directly and via local-project/control.
  // Next authorizes directory selection exclusively through a native dialog.
  const chooser = channel === 'localProjects.chooseNextDirectory'
  const blocked = next
    ? (channel?.startsWith('localProjects.') && !chooser) || channel === 'machineRpc.send'
    : chooser
  const hasAllowedUrl = isTrustedProductRendererUrl(event.senderFrame?.url, {
    mainDirectory: __dirname,
    platform: process.platform,
    devRendererUrl: process.env['ELECTRON_RENDERER_URL'],
    channel
  })

  if (
    blocked ||
    !registered ||
    !mainWindow ||
    mainWindow.isDestroyed() ||
    event.sender !== mainWindow.webContents ||
    event.senderFrame !== event.sender.mainFrame ||
    !hasAllowedUrl
  ) {
    throw new Error('Rejected IPC from an untrusted renderer')
  }
}
