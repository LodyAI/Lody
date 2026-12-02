import { ProductWindowIpcService } from '../product-window-ipc-service'
import { BrowserWindow } from 'electron'
import { assertProductWindowSender } from '../assert-sender'
import { PublicBrowserService } from '../../services/public-browser-service'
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
  type ElectronPublicBrowserVisibilityInput
} from '@lody/shared/electron-ipc'
import { getIpcServiceDeps } from '../ipc-service-deps'
import { getDetachedPanelWindow } from '../../detached-panel-windows'

const services = new WeakMap<BrowserWindow, PublicBrowserService>()
function getWindowBrowser(): { window: BrowserWindow; service: PublicBrowserService } {
  const { event } = getIpcContext()
  assertProductWindowSender(event)
  const window = BrowserWindow.fromWebContents(event.sender)!
  let service = services.get(window)
  if (!service) {
    service =
      window === getIpcServiceDeps().getMainWindow()
        ? getIpcServiceDeps().publicBrowserService
        : new PublicBrowserService(() => window)
    services.set(window, service)
  }
  return { window, service }
}

function resolveHostWindow(
  owner: BrowserWindow,
  targetWindowName?: string
): BrowserWindow | undefined {
  if (!targetWindowName) return owner
  return getDetachedPanelWindow(owner, targetWindowName) ?? owner
}

export class PublicBrowserIpc extends ProductWindowIpcService {
  static override readonly groupName = 'publicBrowser'

  @IpcMethod()
  async create(raw: ElectronPublicBrowserCreateInput) {
    const input = ElectronPublicBrowserCreateInputSchema.parse(raw)
    const { window, service } = getWindowBrowser()
    return service.create(
      input.browserId,
      input.bounds,
      resolveHostWindow(window, input.targetWindowName)
    )
  }

  @IpcMethod()
  async navigate(raw: ElectronPublicBrowserNavigateInput) {
    const input = ElectronPublicBrowserNavigateInputSchema.parse(raw)
    return await getWindowBrowser().service.navigate(input.browserId, input.url)
  }

  @IpcMethod()
  async back(raw: ElectronPublicBrowserIdInput) {
    const input = ElectronPublicBrowserIdInputSchema.parse(raw)
    return getWindowBrowser().service.goBack(input.browserId)
  }

  @IpcMethod()
  async forward(raw: ElectronPublicBrowserIdInput) {
    const input = ElectronPublicBrowserIdInputSchema.parse(raw)
    return getWindowBrowser().service.goForward(input.browserId)
  }

  @IpcMethod()
  async reload(raw: ElectronPublicBrowserIdInput) {
    const input = ElectronPublicBrowserIdInputSchema.parse(raw)
    return getWindowBrowser().service.reload(input.browserId)
  }

  @IpcMethod()
  async stop(raw: ElectronPublicBrowserIdInput) {
    const input = ElectronPublicBrowserIdInputSchema.parse(raw)
    return getWindowBrowser().service.stop(input.browserId)
  }

  @IpcMethod()
  async setBounds(raw: ElectronPublicBrowserBoundsInput) {
    const input = ElectronPublicBrowserBoundsInputSchema.parse(raw)
    const { window, service } = getWindowBrowser()
    return service.setBounds(
      input.browserId,
      input.bounds,
      resolveHostWindow(window, input.targetWindowName)
    )
  }

  @IpcMethod()
  async setVisible(raw: ElectronPublicBrowserVisibilityInput) {
    const input = ElectronPublicBrowserVisibilityInputSchema.parse(raw)
    return getWindowBrowser().service.setVisible(
      input.browserId,
      input.visible,
      input.trackInteraction
    )
  }

  @IpcMethod()
  async destroy(raw: ElectronPublicBrowserIdInput) {
    const input = ElectronPublicBrowserIdInputSchema.parse(raw)
    return getWindowBrowser().service.destroy(input.browserId)
  }
}
