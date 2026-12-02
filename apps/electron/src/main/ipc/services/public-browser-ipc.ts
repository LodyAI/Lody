import { BrowserWindow } from 'electron'
import { getIpcContext, IpcMethod } from 'electron-ipc-decorator'
import {
  ElectronPublicBrowserBoundsInputSchema,
  ElectronPublicBrowserCreateInputSchema,
  ElectronPublicBrowserIdInputSchema,
  ElectronPublicBrowserNavigateInputSchema,
  ElectronPublicBrowserVisibilityInputSchema,
  type ElectronPublicBrowserBoundsInput,
  type ElectronPublicBrowserCreateInput,
  type ElectronPublicBrowserIdInput,
  type ElectronPublicBrowserNavigateInput,
  type ElectronPublicBrowserResult,
  type ElectronPublicBrowserVisibilityInput
} from '@lody/shared/electron-ipc'
import { getDetachedPanelWindow } from '../../detached-panel-windows'
import { getIpcServiceDeps } from '../ipc-service-deps'
import { ProductWindowIpcService } from '../product-window-ipc-service'

function getCallerWindow(): BrowserWindow {
  const window = BrowserWindow.fromWebContents(getIpcContext().event.sender)
  if (!window) throw new Error('Missing public browser owner window')
  return window
}

function resolveHostWindow(
  owner: BrowserWindow,
  targetWindowName?: string
): { ok: true; window: BrowserWindow } | { ok: false; error: string } {
  if (!targetWindowName) return { ok: true, window: owner }
  const detached = getDetachedPanelWindow(owner, targetWindowName)
  if (!detached) {
    return { ok: false, error: 'Detached host window is not available.' }
  }
  return { ok: true, window: detached }
}

export class PublicBrowserIpc extends ProductWindowIpcService {
  static override readonly groupName = 'publicBrowser'

  @IpcMethod()
  async create(raw: ElectronPublicBrowserCreateInput): Promise<ElectronPublicBrowserResult> {
    const input = ElectronPublicBrowserCreateInputSchema.parse(raw)
    const owner = getCallerWindow()
    const host = resolveHostWindow(owner, input.targetWindowName)
    if (!host.ok) return host
    return getIpcServiceDeps().publicBrowserService.create(
      owner,
      input.browserId,
      input.bounds,
      host.window
    )
  }

  @IpcMethod()
  async navigate(raw: ElectronPublicBrowserNavigateInput) {
    const input = ElectronPublicBrowserNavigateInputSchema.parse(raw)
    return await getIpcServiceDeps().publicBrowserService.navigate(
      getCallerWindow(),
      input.browserId,
      input.url
    )
  }

  @IpcMethod()
  async back(raw: ElectronPublicBrowserIdInput) {
    const input = ElectronPublicBrowserIdInputSchema.parse(raw)
    return getIpcServiceDeps().publicBrowserService.goBack(getCallerWindow(), input.browserId)
  }

  @IpcMethod()
  async forward(raw: ElectronPublicBrowserIdInput) {
    const input = ElectronPublicBrowserIdInputSchema.parse(raw)
    return getIpcServiceDeps().publicBrowserService.goForward(getCallerWindow(), input.browserId)
  }

  @IpcMethod()
  async reload(raw: ElectronPublicBrowserIdInput) {
    const input = ElectronPublicBrowserIdInputSchema.parse(raw)
    return getIpcServiceDeps().publicBrowserService.reload(getCallerWindow(), input.browserId)
  }

  @IpcMethod()
  async stop(raw: ElectronPublicBrowserIdInput) {
    const input = ElectronPublicBrowserIdInputSchema.parse(raw)
    return getIpcServiceDeps().publicBrowserService.stop(getCallerWindow(), input.browserId)
  }

  @IpcMethod()
  async setBounds(raw: ElectronPublicBrowserBoundsInput): Promise<ElectronPublicBrowserResult> {
    const input = ElectronPublicBrowserBoundsInputSchema.parse(raw)
    const owner = getCallerWindow()
    const host = resolveHostWindow(owner, input.targetWindowName)
    if (!host.ok) return host
    return getIpcServiceDeps().publicBrowserService.setBounds(
      owner,
      input.browserId,
      input.bounds,
      host.window
    )
  }

  @IpcMethod()
  async setVisible(raw: ElectronPublicBrowserVisibilityInput) {
    const input = ElectronPublicBrowserVisibilityInputSchema.parse(raw)
    return getIpcServiceDeps().publicBrowserService.setVisible(
      getCallerWindow(),
      input.browserId,
      input.visible,
      input.trackInteraction
    )
  }

  @IpcMethod()
  async destroy(raw: ElectronPublicBrowserIdInput) {
    const input = ElectronPublicBrowserIdInputSchema.parse(raw)
    return getIpcServiceDeps().publicBrowserService.destroy(getCallerWindow(), input.browserId)
  }
}
