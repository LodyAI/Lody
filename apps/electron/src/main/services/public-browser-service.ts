import {
  Menu,
  WebContentsView,
  clipboard,
  session,
  shell,
  type BrowserWindow,
  type MenuItemConstructorOptions,
  type Rectangle,
  type Session,
  type WebContents
} from 'electron'
import {
  IPC_PUSH_CHANNELS,
  type ElectronPublicBrowserActionResult,
  type ElectronPublicBrowserBounds,
  type ElectronPublicBrowserResult,
  type ElectronPublicBrowserState
} from '@lody/shared/electron-ipc'
import { parseBrowserAddress } from '@lody/shared/browser-url'
import { formatUnknownError } from '../utils'
import { windowShortcuts, type DockedFocusLease } from '../window-shortcuts'
import {
  extractRegistrableDomain,
  hostMatchesTargetDomain,
  normalizeHostname
} from './browser-cookie-import-core'
import {
  PUBLIC_BROWSER_PARTITION,
  isAllowedPublicBrowserPermission,
  isPopupNavigationAllowed,
  isPublicWebDestination,
  sanitizePublicBrowserUserAgent,
  shouldAllowPublicBrowserPopup
} from './public-browser-session'
import { isNavigationAbortError, mergePublicBrowserState } from './public-browser-state'
import { observePublicBrowserInteraction } from './public-browser-interaction'

type PublicBrowserRecord = {
  browserId: string
  view: WebContentsView
  ownerWindow: BrowserWindow
  hostWindow: BrowserWindow
  state: ElectronPublicBrowserState
  visible: boolean
  focusLease: DockedFocusLease | null
  trackInteraction: boolean
  lastUsedAt: number
  navigationSequence: number
}

const MAX_PUBLIC_BROWSER_RECORDS = 16

const toState = (
  record: PublicBrowserRecord,
  patch: Partial<ElectronPublicBrowserState> = {}
): ElectronPublicBrowserState =>
  mergePublicBrowserState(
    record.state,
    {
      committedUrl: record.view.webContents.getURL() || undefined,
      committedTitle: record.view.webContents.getTitle() || undefined,
      canGoBack: record.view.webContents.navigationHistory.canGoBack(),
      canGoForward: record.view.webContents.navigationHistory.canGoForward()
    },
    patch
  )

/**
 * The only check on a public-browser navigation is engine routing: the address must parse as
 * public-web, so a loopback address goes to Managed Preview instead of being shown from this
 * machine. That is a check on the hostname TEXT, not on where it resolves — a public name
 * with a loopback `A` record (`localtest.me`, `127.0.0.1.nip.io`) still renders here, showing
 * this machine's own loopback rather than the agent's. That is a routing miss, not an
 * exposure: it is the user's own machine, reachable from their own Chrome. Resolving every
 * hostname to close it is exactly the guard removed below, and it cost every fake-IP proxy
 * user their browser.
 *
 * There is deliberately NO network guard here — no resolver check, no per-request hostname
 * policy. This view is a plain sandboxed `WebContentsView` with no preload, no script
 * injection, no page capture, and no agent-facing tool; the only thing that reads what it
 * renders is the person looking at it. It is therefore strictly less capable than the user's
 * own Chrome, which happily reaches the same LAN, and a DNS guard bought nothing except a
 * broken browser for everyone behind a fake-IP proxy. If this view ever gains a non-human
 * reader — agent DOM access, screenshots, a preload bridge — that guard must come back,
 * attached to the agent-driven path rather than to human navigation.
 */
const assertPublicUrl = (rawUrl: string): string => {
  const parsed = parseBrowserAddress(rawUrl)
  if (parsed.engine !== 'public-web') {
    throw new Error('Public browser only accepts public HTTP(S) destinations.')
  }
  return parsed.logicalUrl
}

const normalizeBounds = (window: BrowserWindow, bounds: ElectronPublicBrowserBounds): Rectangle => {
  const [contentWidth, contentHeight] = window.getContentSize()
  const normalized = {
    x: Math.round(bounds.x),
    y: Math.round(bounds.y),
    width: Math.round(bounds.width),
    height: Math.round(bounds.height)
  }
  if (
    normalized.x < 0 ||
    normalized.y < 0 ||
    normalized.width < 1 ||
    normalized.height < 1 ||
    normalized.x + normalized.width > contentWidth ||
    normalized.y + normalized.height > contentHeight
  ) {
    throw new Error('Public browser bounds are outside the host window content area.')
  }
  return {
    x: normalized.x,
    y: normalized.y,
    width: Math.min(normalized.width, contentWidth - normalized.x),
    height: Math.min(normalized.height, contentHeight - normalized.y)
  }
}

export class PublicBrowserService {
  private readonly recordsByOwner = new WeakMap<BrowserWindow, Map<string, PublicBrowserRecord>>()
  private readonly allRecords = new Set<PublicBrowserRecord>()
  private readonly observedWindows = new WeakSet<BrowserWindow>()
  private readonly configuredSessions = new WeakSet<Session>()

  getSharedSession(): Session {
    const browserSession = session.fromPartition(PUBLIC_BROWSER_PARTITION)
    this.ensureSessionConfigured(browserSession)
    return browserSession
  }

  create(
    ownerWindow: BrowserWindow,
    browserId: string,
    bounds: ElectronPublicBrowserBounds,
    hostWindow: BrowserWindow
  ): ElectronPublicBrowserResult {
    let createdRecord: PublicBrowserRecord | null = null
    try {
      if (ownerWindow.isDestroyed() || hostWindow.isDestroyed()) {
        return { ok: false, error: 'The target Electron window is not available.' }
      }

      const existing = this.getRecord(ownerWindow, browserId)
      if (
        existing &&
        !existing.ownerWindow.isDestroyed() &&
        !existing.view.webContents.isDestroyed()
      ) {
        const normalizedBounds = normalizeBounds(hostWindow, bounds)
        this.reparentIfNeeded(existing, hostWindow)
        existing.view.setBounds(normalizedBounds)
        existing.view.setVisible(true)
        existing.visible = true
        existing.lastUsedAt = performance.now()
        this.publish(existing)
        return { ok: true, state: existing.state }
      }
      if (existing) this.disposeRecord(existing)

      const capacityFailure = this.evictHiddenRecordAtCapacity()
      if (capacityFailure) return { ok: false, error: capacityFailure }
      const normalizedBounds = normalizeBounds(hostWindow, bounds)
      const view = new WebContentsView({
        webPreferences: {
          partition: PUBLIC_BROWSER_PARTITION,
          nodeIntegration: false,
          contextIsolation: true,
          sandbox: true,
          webSecurity: true,
          allowRunningInsecureContent: false,
          disableBlinkFeatures: 'WebRTC',
          spellcheck: false
        }
      })
      const record: PublicBrowserRecord = {
        browserId,
        view,
        ownerWindow,
        hostWindow,
        state: {
          browserId,
          phase: 'idle',
          canGoBack: false,
          canGoForward: false
        },
        visible: true,
        focusLease: null,
        trackInteraction: false,
        lastUsedAt: performance.now(),
        navigationSequence: 0
      }
      createdRecord = record
      this.setRecord(ownerWindow, record)
      this.configureSession(record)
      this.configureWebContents(record)
      hostWindow.contentView.addChildView(view)
      view.setBounds(normalizedBounds)
      view.setVisible(true)
      this.observeWindow(ownerWindow)
      this.observeWindow(hostWindow)
      this.publish(record)
      return { ok: true, state: record.state }
    } catch (error) {
      if (createdRecord) this.disposeRecord(createdRecord)
      return { ok: false, error: formatUnknownError(error) }
    }
  }

  async navigate(
    ownerWindow: BrowserWindow,
    browserId: string,
    rawUrl: string
  ): Promise<ElectronPublicBrowserResult> {
    const record = this.getRecord(ownerWindow, browserId)
    if (!record) return { ok: false, error: 'Public browser surface has not been created.' }
    const navigationSequence = ++record.navigationSequence
    try {
      record.lastUsedAt = performance.now()
      const url = assertPublicUrl(rawUrl)
      if (record.navigationSequence !== navigationSequence) {
        return { ok: true, state: record.state }
      }
      if (record.state.phase === 'ready' && record.view.webContents.getURL() === url) {
        this.publish(record, { phase: 'ready', error: undefined, blockedUrl: undefined })
        return { ok: true, state: record.state }
      }
      this.publish(record, { phase: 'loading', url, error: undefined, blockedUrl: undefined })
      await record.view.webContents.loadURL(url)
      if (record.navigationSequence !== navigationSequence) {
        return { ok: true, state: record.state }
      }
      return { ok: true, state: record.state }
    } catch (error) {
      if (
        record.navigationSequence !== navigationSequence ||
        isNavigationAbortError(error) ||
        record.view.webContents.isDestroyed()
      ) {
        return { ok: true, state: record.state }
      }
      const message = formatUnknownError(error)
      this.publish(record, { phase: 'error', error: message })
      return { ok: false, error: message }
    }
  }

  goBack(ownerWindow: BrowserWindow, browserId: string): ElectronPublicBrowserResult {
    const record = this.getRecord(ownerWindow, browserId)
    if (!record) return { ok: false, error: 'Public browser surface has not been created.' }
    if (!record.view.webContents.navigationHistory.canGoBack()) {
      return { ok: false, error: 'No previous public browser history entry.' }
    }
    record.navigationSequence += 1
    record.view.webContents.navigationHistory.goBack()
    return { ok: true, state: record.state }
  }

  goForward(ownerWindow: BrowserWindow, browserId: string): ElectronPublicBrowserResult {
    const record = this.getRecord(ownerWindow, browserId)
    if (!record) return { ok: false, error: 'Public browser surface has not been created.' }
    if (!record.view.webContents.navigationHistory.canGoForward()) {
      return { ok: false, error: 'No next public browser history entry.' }
    }
    record.navigationSequence += 1
    record.view.webContents.navigationHistory.goForward()
    return { ok: true, state: record.state }
  }

  reload(ownerWindow: BrowserWindow, browserId: string): ElectronPublicBrowserResult {
    const record = this.getRecord(ownerWindow, browserId)
    if (!record) return { ok: false, error: 'Public browser surface has not been created.' }
    record.navigationSequence += 1
    record.view.webContents.reload()
    return { ok: true, state: record.state }
  }

  stop(ownerWindow: BrowserWindow, browserId: string): ElectronPublicBrowserResult {
    const record = this.getRecord(ownerWindow, browserId)
    if (!record) return { ok: false, error: 'Public browser surface has not been created.' }
    record.navigationSequence += 1
    record.view.webContents.stop()
    this.publish(record, { phase: record.view.webContents.getURL() ? 'ready' : 'idle' })
    return { ok: true, state: record.state }
  }

  setBounds(
    ownerWindow: BrowserWindow,
    browserId: string,
    bounds: ElectronPublicBrowserBounds,
    hostWindow: BrowserWindow
  ): ElectronPublicBrowserResult {
    const record = this.getRecord(ownerWindow, browserId)
    if (!record) return { ok: false, error: 'Public browser surface has not been created.' }
    if (hostWindow.isDestroyed() || record.view.webContents.isDestroyed()) {
      return { ok: false, error: 'The target Electron window is not available.' }
    }
    try {
      const normalizedBounds = normalizeBounds(hostWindow, bounds)
      this.reparentIfNeeded(record, hostWindow)
      record.view.setBounds(normalizedBounds)
      return { ok: true, state: record.state }
    } catch (error) {
      return { ok: false, error: formatUnknownError(error) }
    }
  }

  setVisible(
    ownerWindow: BrowserWindow,
    browserId: string,
    visible: boolean,
    trackInteraction?: boolean
  ): ElectronPublicBrowserResult {
    const record = this.getRecord(ownerWindow, browserId)
    if (!record) return { ok: false, error: 'Public browser surface has not been created.' }
    record.view.setVisible(visible)
    record.visible = visible
    if (!visible) this.clearRecordFocus(record)
    if (trackInteraction !== undefined) record.trackInteraction = trackInteraction
    record.lastUsedAt = performance.now()
    return { ok: true, state: record.state }
  }

  destroy(ownerWindow: BrowserWindow, browserId: string): ElectronPublicBrowserResult {
    const record = this.getRecord(ownerWindow, browserId)
    if (!record) return { ok: false, error: 'Public browser surface has not been created.' }
    this.disposeRecord(record)
    return { ok: true, state: record.state }
  }

  destroyAll(): void {
    for (const record of [...this.allRecords]) this.disposeRecord(record)
  }

  async openExternal(rawUrl: string): Promise<ElectronPublicBrowserActionResult> {
    try {
      const url = assertPublicUrl(rawUrl)
      await shell.openExternal(url)
      return { ok: true }
    } catch (error) {
      return { ok: false, error: formatUnknownError(error) }
    }
  }

  async clearSiteData(
    ownerWindow: BrowserWindow,
    browserId: string,
    rawUrl: string
  ): Promise<ElectronPublicBrowserActionResult> {
    try {
      const logicalUrl = assertPublicUrl(rawUrl)
      const parsedUrl = new URL(logicalUrl)
      const domain = extractRegistrableDomain(parsedUrl.hostname)
      const browserSession = this.getSharedSession()

      const allCookies = await browserSession.cookies.get({})
      let clearedCount = 0
      for (const cookie of allCookies) {
        if (!cookie.domain || !hostMatchesTargetDomain(cookie.domain, domain)) continue
        const cleanHost = normalizeHostname(cookie.domain)
        if (!cleanHost) continue
        const urlHost = cleanHost.includes(':') ? `[${cleanHost}]` : cleanHost
        const scheme = cookie.secure ? 'https' : 'http'
        const cookiePath = cookie.path && cookie.path.startsWith('/') ? cookie.path : '/'
        try {
          await browserSession.cookies.remove(`${scheme}://${urlHost}${cookiePath}`, cookie.name)
          clearedCount += 1
        } catch {}
      }

      await browserSession.clearStorageData({ origin: parsedUrl.origin })
      await browserSession.cookies.flushStore()

      const record = this.getRecord(ownerWindow, browserId)
      if (record && !record.view.webContents.isDestroyed()) {
        record.navigationSequence += 1
        record.view.webContents.reload()
      }
      return { ok: true, domain, clearedCount }
    } catch (error) {
      return { ok: false, error: formatUnknownError(error) }
    }
  }

  async clearAllBrowserData(): Promise<ElectronPublicBrowserActionResult> {
    try {
      const browserSession = this.getSharedSession()
      await browserSession.clearStorageData()
      await browserSession.clearCache()
      await browserSession.cookies.flushStore()
      return { ok: true }
    } catch (error) {
      return { ok: false, error: formatUnknownError(error) }
    }
  }

  private getRecord(
    ownerWindow: BrowserWindow,
    browserId: string
  ): PublicBrowserRecord | undefined {
    return this.recordsByOwner.get(ownerWindow)?.get(browserId)
  }

  private setRecord(ownerWindow: BrowserWindow, record: PublicBrowserRecord): void {
    let ownerRecords = this.recordsByOwner.get(ownerWindow)
    if (!ownerRecords) {
      ownerRecords = new Map()
      this.recordsByOwner.set(ownerWindow, ownerRecords)
    }
    ownerRecords.set(record.browserId, record)
    this.allRecords.add(record)
  }

  private configureSession(record: PublicBrowserRecord): void {
    this.ensureSessionConfigured(record.view.webContents.session)
  }

  private ensureSessionConfigured(browserSession: Session): void {
    if (this.configuredSessions.has(browserSession)) return
    this.configuredSessions.add(browserSession)
    browserSession.setUserAgent(sanitizePublicBrowserUserAgent(browserSession.getUserAgent()))
    browserSession.setPermissionCheckHandler((_webContents, permission) =>
      isAllowedPublicBrowserPermission(permission)
    )
    browserSession.setPermissionRequestHandler((_webContents, permission, callback) => {
      callback(isAllowedPublicBrowserPermission(permission))
    })
    browserSession.on('will-download', (event) => event.preventDefault())
  }

  private configurePopupWebContents(popupContents: WebContents): void {
    const enforcePopupRouting = (details: { url: string; preventDefault: () => void }): void => {
      if (isPopupNavigationAllowed(details.url)) return
      details.preventDefault()
    }
    popupContents.on('will-navigate', enforcePopupRouting)
    popupContents.on('will-redirect', enforcePopupRouting)
    popupContents.setWindowOpenHandler((details) => {
      if (isPublicWebDestination(details.url)) {
        void popupContents.loadURL(assertPublicUrl(details.url)).catch(() => {})
      }
      return { action: 'deny' }
    })
  }

  private attachContextMenu(record: PublicBrowserRecord): void {
    const contents = record.view.webContents
    contents.on('context-menu', (_event, params) => {
      if (record.hostWindow.isDestroyed() || contents.isDestroyed()) return
      const template: MenuItemConstructorOptions[] = [
        {
          label: 'Back',
          enabled: contents.navigationHistory.canGoBack(),
          click: () => contents.navigationHistory.goBack()
        },
        {
          label: 'Forward',
          enabled: contents.navigationHistory.canGoForward(),
          click: () => contents.navigationHistory.goForward()
        },
        {
          label: 'Reload',
          click: () => contents.reload()
        }
      ]

      if (params.isEditable) {
        template.push(
          { type: 'separator' },
          { role: 'cut', enabled: params.editFlags.canCut },
          { role: 'copy', enabled: params.editFlags.canCopy },
          { role: 'paste', enabled: params.editFlags.canPaste },
          { role: 'selectAll', enabled: params.editFlags.canSelectAll }
        )
      } else if (params.selectionText.trim().length > 0) {
        template.push({ type: 'separator' }, { role: 'copy' })
      }

      if (params.linkURL && isPublicWebDestination(params.linkURL)) {
        const safeLinkUrl = assertPublicUrl(params.linkURL)
        template.push(
          { type: 'separator' },
          {
            label: 'Copy Link Address',
            click: () => clipboard.writeText(safeLinkUrl)
          },
          {
            label: 'Open Link in Default Browser',
            click: () => {
              void shell.openExternal(safeLinkUrl)
            }
          }
        )
      }

      const currentUrl = contents.getURL()
      if (currentUrl && isPublicWebDestination(currentUrl)) {
        const safeCurrentUrl = assertPublicUrl(currentUrl)
        template.push(
          { type: 'separator' },
          {
            label: 'Open Page in Default Browser',
            click: () => {
              void shell.openExternal(safeCurrentUrl)
            }
          }
        )
      }

      Menu.buildFromTemplate(template).popup({ window: record.hostWindow })
    })
  }

  private configureWebContents(record: PublicBrowserRecord): void {
    const contents = record.view.webContents
    let escapeConsumedInput: Electron.Input | null = null
    contents.on('before-input-event', (event, input) => {
      if (!record.visible || record.hostWindow.isDestroyed()) return
      if (windowShortcuts.tryExitDockedFocusOnInput(record.hostWindow, input)) {
        escapeConsumedInput = input
        event.preventDefault()
        this.clearRecordFocus(record)
        if (!record.hostWindow.webContents.isDestroyed()) {
          record.hostWindow.webContents.focus()
        }
      }
    })
    const stopObserving = observePublicBrowserInteraction(
      contents,
      (source) => {
        if (
          !record.trackInteraction ||
          !record.visible ||
          record.ownerWindow.isDestroyed() ||
          record.hostWindow.isDestroyed() ||
          !record.hostWindow.isFocused()
        )
          return
        record.ownerWindow.webContents.send(IPC_PUSH_CHANNELS.publicBrowserInteraction, {
          browserId: record.browserId,
          source
        })
      },
      {
        shouldIgnoreKeyDown: (input) => {
          if (escapeConsumedInput === input) {
            escapeConsumedInput = null
            return true
          }
          return false
        }
      }
    )
    contents.once('destroyed', () => {
      stopObserving()
      this.clearRecordFocus(record)
    })
    contents.on('focus', () => {
      if (
        !record.visible ||
        record.ownerWindow.isDestroyed() ||
        record.hostWindow.isDestroyed() ||
        record.focusLease
      ) {
        return
      }
      const lease = windowShortcuts.acquirePublicBrowserFocus(
        record.hostWindow,
        record.browserId,
        () => {
          if (record.focusLease !== lease) return
          record.focusLease = null
          this.sendFocusState(record, false)
        }
      )
      if (!lease) return
      record.focusLease = lease
      this.sendFocusState(record, true)
    })
    contents.on('blur', () => {
      this.clearRecordFocus(record)
    })
    this.attachContextMenu(record)
    contents.setWindowOpenHandler((details) => {
      if (shouldAllowPublicBrowserPopup(details)) {
        return {
          action: 'allow',
          overrideBrowserWindowOptions: {
            parent: record.hostWindow.isDestroyed() ? undefined : record.hostWindow,
            width: 520,
            height: 680,
            autoHideMenuBar: true,
            webPreferences: {
              partition: PUBLIC_BROWSER_PARTITION,
              nodeIntegration: false,
              contextIsolation: true,
              sandbox: true,
              webSecurity: true,
              allowRunningInsecureContent: false,
              disableBlinkFeatures: 'WebRTC',
              spellcheck: false
            }
          }
        }
      }
      if (isPublicWebDestination(details.url)) {
        void this.navigate(record.ownerWindow, record.browserId, details.url)
      }
      return { action: 'deny' }
    })
    contents.on('did-create-window', (childWindow) => {
      this.configurePopupWebContents(childWindow.webContents)
    })
    // Both events, as `installNavigationGuard` in `window.ts` does. `will-navigate`
    // does not fire for a server-side 3xx, so a public page redirecting to loopback
    // would otherwise commit here — the engine split has to hold for the hop the
    // server chose, not only the one the page did.
    const enforceEngineRouting = (details: { url: string; preventDefault: () => void }): void => {
      try {
        if (parseBrowserAddress(details.url).engine === 'public-web') return
      } catch {
        // The structured error is published below.
      }
      details.preventDefault()
      this.publish(record, {
        phase: 'error',
        error: 'Navigation left the public web boundary.',
        blockedUrl: details.url
      })
    }
    contents.on('will-navigate', enforceEngineRouting)
    contents.on('will-redirect', enforceEngineRouting)
    contents.on('did-start-loading', () => {
      this.publish(record, { phase: 'loading', error: undefined, blockedUrl: undefined })
    })
    contents.on('did-stop-loading', () => {
      this.publish(
        record,
        record.state.phase === 'error' ? {} : { phase: contents.getURL() ? 'ready' : 'idle' }
      )
    })
    contents.on('did-navigate', (_event, url) => this.publish(record, { url }))
    contents.on('did-navigate-in-page', (_event, url, isMainFrame) => {
      if (isMainFrame) this.publish(record, { url })
    })
    contents.on('page-title-updated', (_event, title) => this.publish(record, { title }))
    contents.on(
      'did-fail-load',
      (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
        if (!isMainFrame || isNavigationAbortError({ errno: errorCode })) return
        this.publish(record, {
          phase: 'error',
          url: validatedURL,
          error: errorDescription
        })
      }
    )
    contents.on('render-process-gone', (_event, details) => {
      this.publish(record, {
        phase: 'crashed',
        error: `Public browser renderer exited: ${details.reason}`
      })
    })
  }

  private sendFocusState(record: PublicBrowserRecord, focused: boolean): void {
    if (!record.ownerWindow.isDestroyed() && !record.ownerWindow.webContents.isDestroyed()) {
      record.ownerWindow.webContents.send(IPC_PUSH_CHANNELS.publicBrowserFocus, {
        browserId: record.browserId,
        focused
      })
    }
  }

  private clearRecordFocus(record: PublicBrowserRecord): void {
    const lease = record.focusLease
    if (!lease) return
    record.focusLease = null
    lease.release()
    this.sendFocusState(record, false)
  }

  private publish(
    record: PublicBrowserRecord,
    patch: Partial<ElectronPublicBrowserState> = {}
  ): void {
    if (record.view.webContents.isDestroyed()) return
    record.state = toState(record, patch)
    if (!record.ownerWindow.isDestroyed()) {
      record.ownerWindow.webContents.send(IPC_PUSH_CHANNELS.publicBrowserState, record.state)
    }
  }

  private observeWindow(window: BrowserWindow): void {
    if (this.observedWindows.has(window)) return
    this.observedWindows.add(window)
    window.on('close', () => this.rehomeHostedRecords(window))
    window.once('closed', () => this.destroyWindowRecords(window))
  }

  private detachView(host: BrowserWindow, view: WebContentsView): void {
    if (host.isDestroyed()) return
    try {
      host.contentView.removeChildView(view)
    } catch {}
  }

  private reparentIfNeeded(record: PublicBrowserRecord, nextHost: BrowserWindow): void {
    if (record.hostWindow === nextHost) return
    if (nextHost.isDestroyed() || record.view.webContents.isDestroyed()) {
      throw new Error('The target Electron window is not available.')
    }
    this.clearRecordFocus(record)
    this.detachView(record.hostWindow, record.view)
    nextHost.contentView.addChildView(record.view)
    record.hostWindow = nextHost
    this.observeWindow(nextHost)
  }

  private evictHiddenRecordAtCapacity(): string | null {
    if (this.allRecords.size < MAX_PUBLIC_BROWSER_RECORDS) return null
    const candidate = [...this.allRecords]
      .filter((record) => !record.visible)
      .sort((left, right) => left.lastUsedAt - right.lastUsedAt)[0]
    if (!candidate) {
      return `Public browser capacity reached (${MAX_PUBLIC_BROWSER_RECORDS}) with no hidden surface available for eviction.`
    }
    this.disposeRecord(candidate)
    return null
  }

  private rehomeHostedRecords(closingHost: BrowserWindow): void {
    for (const record of [...this.allRecords]) {
      if (record.hostWindow !== closingHost || record.ownerWindow === closingHost) continue
      if (record.ownerWindow.isDestroyed() || record.view.webContents.isDestroyed()) {
        this.disposeRecord(record)
        continue
      }
      try {
        this.clearRecordFocus(record)
        record.view.setVisible(false)
        record.visible = false
        this.detachView(closingHost, record.view)
        record.ownerWindow.contentView.addChildView(record.view)
        record.hostWindow = record.ownerWindow
      } catch {
        this.disposeRecord(record)
      }
    }
  }

  private destroyWindowRecords(window: BrowserWindow): void {
    this.rehomeHostedRecords(window)
    const ownerRecords = this.recordsByOwner.get(window)
    if (!ownerRecords) return
    for (const record of [...ownerRecords.values()]) {
      this.disposeRecord(record)
    }
  }

  private disposeRecord(record: PublicBrowserRecord): void {
    this.clearRecordFocus(record)
    record.navigationSequence += 1
    this.allRecords.delete(record)
    const ownerRecords = this.recordsByOwner.get(record.ownerWindow)
    if (ownerRecords?.get(record.browserId) === record) {
      ownerRecords.delete(record.browserId)
      if (ownerRecords.size === 0) this.recordsByOwner.delete(record.ownerWindow)
    }
    this.detachView(record.hostWindow, record.view)
    if (!record.view.webContents.isDestroyed()) record.view.webContents.close()
  }
}
