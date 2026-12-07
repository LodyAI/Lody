import type { BrowserWindow } from 'electron'
import { IpcMethod } from 'electron-ipc-decorator'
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

  private withResolvedHost(
    input: ElectronPublicBrowserBoundsInput,
    run: (owner: BrowserWindow, host: BrowserWindow) => ElectronPublicBrowserResult
  ): ElectronPublicBrowserResult {
    const owner = this.getSenderWindow()
    const host = resolveHostWindow(owner, input.targetWindowName)
    if (!host.ok) return host
    return run(owner, host.window)
  }

  @IpcMethod()
  async create(raw: ElectronPublicBrowserCreateInput): Promise<ElectronPublicBrowserResult> {
    const input = ElectronPublicBrowserCreateInputSchema.parse(raw)
    return this.withResolvedHost(input, (owner, host) =>
      getIpcServiceDeps().publicBrowserService.create(owner, input.browserId, input.bounds, host)
    )
  }

  @IpcMethod()
  async navigate(raw: ElectronPublicBrowserNavigateInput) {
    const input = ElectronPublicBrowserNavigateInputSchema.parse(raw)
    return await getIpcServiceDeps().publicBrowserService.navigate(
      this.getSenderWindow(),
      input.browserId,
      input.url
    )
  }

  @IpcMethod()
  async back(raw: ElectronPublicBrowserIdInput) {
    const input = ElectronPublicBrowserIdInputSchema.parse(raw)
    return getIpcServiceDeps().publicBrowserService.goBack(this.getSenderWindow(), input.browserId)
  }

  @IpcMethod()
  async forward(raw: ElectronPublicBrowserIdInput) {
    const input = ElectronPublicBrowserIdInputSchema.parse(raw)
    return getIpcServiceDeps().publicBrowserService.goForward(
      this.getSenderWindow(),
      input.browserId
    )
  }

  @IpcMethod()
  async reload(raw: ElectronPublicBrowserIdInput) {
    const input = ElectronPublicBrowserIdInputSchema.parse(raw)
    return getIpcServiceDeps().publicBrowserService.reload(this.getSenderWindow(), input.browserId)
  }

  @IpcMethod()
  async stop(raw: ElectronPublicBrowserIdInput) {
    const input = ElectronPublicBrowserIdInputSchema.parse(raw)
    return getIpcServiceDeps().publicBrowserService.stop(this.getSenderWindow(), input.browserId)
  }

  @IpcMethod()
  async setBounds(raw: ElectronPublicBrowserBoundsInput): Promise<ElectronPublicBrowserResult> {
    const input = ElectronPublicBrowserBoundsInputSchema.parse(raw)
    return this.withResolvedHost(input, (owner, host) =>
      getIpcServiceDeps().publicBrowserService.setBounds(owner, input.browserId, input.bounds, host)
    )
  }

  @IpcMethod()
  async setVisible(raw: ElectronPublicBrowserVisibilityInput) {
    const input = ElectronPublicBrowserVisibilityInputSchema.parse(raw)
    return getIpcServiceDeps().publicBrowserService.setVisible(
      this.getSenderWindow(),
      input.browserId,
      input.visible,
      input.trackInteraction
    )
  }

  @IpcMethod()
  async destroy(raw: ElectronPublicBrowserIdInput) {
    const input = ElectronPublicBrowserIdInputSchema.parse(raw)
    return getIpcServiceDeps().publicBrowserService.destroy(this.getSenderWindow(), input.browserId)
  }
}
