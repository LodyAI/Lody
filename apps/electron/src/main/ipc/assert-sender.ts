import { BrowserWindow, type IpcMainInvokeEvent, type IpcMainEvent } from 'electron'
import { isNextIpcInvokeChannel } from '../../preload/ipc-invoke-policy'
import { isTrustedProductRendererUrl } from './product-renderer-url'
import { productWindows } from '../window-state'

declare const __LODY_NEXT_BUILD__: boolean
declare const __LODY_NEXT_CLOUD_BUILD__: boolean
const next = typeof __LODY_NEXT_BUILD__ !== 'undefined' && __LODY_NEXT_BUILD__ === true
const nextCloud =
  typeof __LODY_NEXT_CLOUD_BUILD__ !== 'undefined' && __LODY_NEXT_CLOUD_BUILD__ === true

// Handlers like `app-ipc` and `auth-ipc` re-invoke `assertProductWindowSender(event)`
// without a channel inside the method body after `ProductWindowIpcService.registerMethod`
// already validated the exact channel on that same event object.
const verifiedNextEvents = new WeakSet<object>()

export function assertProductWindowSender(
  event: IpcMainInvokeEvent | IpcMainEvent,
  channel?: string
): void {
  const mainWindow = BrowserWindow.fromWebContents(event.sender)
  const registered = mainWindow && productWindows.has(mainWindow)
  // Legacy project control accepts paths, both directly and via local-project/control.
  // Next enforces a strict compile-time allowlist; bare no-channel calls are allowed
  // only for an event already cleared by `ProductWindowIpcService.registerMethod`.
  const blocked = next
    ? channel === undefined
      ? !verifiedNextEvents.has(event)
      : !isNextIpcInvokeChannel(channel, nextCloud)
    : channel === 'localProjects.chooseNextDirectory'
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
  if (next && channel !== undefined) {
    verifiedNextEvents.add(event)
  }
}
