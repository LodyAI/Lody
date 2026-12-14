import type { BrowserWindow } from 'electron'
import { IpcMethod } from 'electron-ipc-decorator'
import {
  ElectronPublicBrowserBoundsInputSchema,
  ElectronPublicBrowserClearSiteDataInputSchema,
  ElectronPublicBrowserCreateInputSchema,
  ElectronPublicBrowserIdInputSchema,
  ElectronPublicBrowserImportCookiesInputSchema,
  ElectronPublicBrowserNavigateInputSchema,
  ElectronPublicBrowserUrlInputSchema,
  ElectronPublicBrowserVisibilityInputSchema,
  type ElectronPublicBrowserActionResult,
  type ElectronPublicBrowserBoundsInput,
  type ElectronPublicBrowserClearSiteDataInput,
  type ElectronPublicBrowserCreateInput,
  type ElectronPublicBrowserIdInput,
  type ElectronPublicBrowserImportCookiesInput,
  type ElectronPublicBrowserImportCookiesResult,
  type ElectronPublicBrowserListProfilesResult,
  type ElectronPublicBrowserNavigateInput,
  type ElectronPublicBrowserResult,
  type ElectronPublicBrowserUrlInput,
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

  @IpcMethod()
  async openExternal(
    raw: ElectronPublicBrowserUrlInput
  ): Promise<ElectronPublicBrowserActionResult> {
    const input = ElectronPublicBrowserUrlInputSchema.parse(raw)
    return await getIpcServiceDeps().publicBrowserService.openExternal(input.url)
  }

  @IpcMethod()
  async clearSiteData(
    raw: ElectronPublicBrowserClearSiteDataInput
  ): Promise<ElectronPublicBrowserActionResult> {
    const input = ElectronPublicBrowserClearSiteDataInputSchema.parse(raw)
    return await getIpcServiceDeps().publicBrowserService.clearSiteData(
      this.getSenderWindow(),
      input.browserId,
      input.url
    )
  }

  @IpcMethod()
  async clearAllData(): Promise<ElectronPublicBrowserActionResult> {
    return await getIpcServiceDeps().publicBrowserService.clearAllBrowserData()
  }

  @IpcMethod()
  async listExternalProfiles(): Promise<ElectronPublicBrowserListProfilesResult> {
    return await getIpcServiceDeps().browserCookieImportService.listProfiles()
  }

  @IpcMethod()
  async importCookies(
    raw: ElectronPublicBrowserImportCookiesInput
  ): Promise<ElectronPublicBrowserImportCookiesResult> {
    const input = ElectronPublicBrowserImportCookiesInputSchema.parse(raw)
    const deps = getIpcServiceDeps()
    return await deps.browserCookieImportService.importIntoPublicBrowser({
      ownerWindow: this.getSenderWindow(),
      browserId: input.browserId,
      source: input.source,
      profileId: input.profileId,
      url: input.url,
      getTargetSession: () => deps.publicBrowserService.getSharedSession(),
      reloadBrowser: (ownerWindow, browserId) => {
        deps.publicBrowserService.reload(ownerWindow, browserId)
      }
    })
  }
}
