import type { WebContents } from 'electron'
import type { ResolvedWindowTheme } from '../window-theme'

type FrameContents = Pick<WebContents, 'debugger' | 'isDestroyed' | 'on'>
type AttachedToTarget = {
  sessionId?: unknown
  targetInfo?: { type?: unknown }
  waitingForDebugger?: unknown
}

const AUTO_ATTACH = {
  autoAttach: true,
  waitForDebuggerOnStart: false,
  flatten: true,
  filter: [{ type: 'iframe', exclude: false }, { exclude: true }]
}

const owners = new WeakMap<FrameContents, FrameColorScheme>()
const watched = new WeakSet<FrameContents>()

class FrameColorScheme {
  /** Attached iframe sessions. */
  private readonly frames = new Set<string>()
  private reattached = false

  constructor(
    private readonly contents: FrameContents,
    private readonly cdp: WebContents['debugger'],
    private theme: ResolvedWindowTheme
  ) {}

  /**
   * Returns once the page commands are dispatched, not once Chromium has applied
   * them; `setMcpAppFramesActive` resolves on that, and the card then assigns the
   * frame's `src`. First paint is dark only because of Chromium's ordering:
   * `debugger.sendCommand` reaches the browser-side handlers synchronously, so
   * `Target.setAutoAttach` is in effect before the IPC reply, and the emulation
   * sent on `attachedToTarget` is queued until the frame commits, ahead of the
   * proxy script. If an Electron or Chromium upgrade changes that ordering, the
   * frame paints light first and apps that follow the media query `change` event
   * flip afterwards; `@LODY-MCPAPP-001` asserts `first: 'dark'` to catch it. A
   * failed command is only logged and leaves Chromium's own value.
   */
  start(): boolean {
    this.cdp.on('message', this.onMessage)
    this.cdp.on('detach', this.onDetach)
    try {
      this.cdp.attach('1.3')
    } catch {
      this.stop()
      return false
    }
    this.emulate(undefined)
    this.send('Target.setAutoAttach', AUTO_ATTACH, undefined, true)
    return true
  }

  sync(theme: ResolvedWindowTheme): void {
    if (theme === this.theme) return
    this.theme = theme
    this.emulate(undefined)
    for (const sessionId of this.frames) this.emulate(sessionId)
  }

  /** Detaching the client drops this session's overrides, so frames return to Chromium's own value. */
  close(): void {
    this.stop()
    try {
      this.cdp.detach()
    } catch {}
  }

  private stop(): void {
    this.cdp.removeListener('message', this.onMessage)
    this.cdp.removeListener('detach', this.onDetach)
    this.frames.clear()
  }

  private readonly onMessage = (
    _event: unknown,
    method: string,
    params: Record<string, unknown>,
    sessionId?: string
  ): void => {
    if (method === 'Target.attachedToTarget') {
      this.adopt(params as AttachedToTarget, sessionId || undefined)
    } else if (method === 'Target.detachedFromTarget' && typeof params.sessionId === 'string') {
      this.frames.delete(params.sessionId)
    }
  }

  /** Electron reports `target closed` once the window's contents are gone. */
  private readonly onDetach = (_event: unknown, reason: string): void => {
    this.stop()
    if (reason !== 'target closed' && !this.reattached && !this.contents.isDestroyed()) {
      this.reattached = true
      if (this.start()) return
    }
    if (owners.get(this.contents) === this) owners.delete(this.contents)
  }

  private adopt(event: AttachedToTarget, parent: string | undefined): void {
    const child = event.sessionId
    if (typeof child !== 'string' || child === '') return
    try {
      if (event.targetInfo?.type === 'iframe') {
        this.frames.add(child)
        this.emulate(child)
        this.send('Target.setAutoAttach', AUTO_ATTACH, child)
      }
    } finally {
      if (event.waitingForDebugger === true) {
        this.send('Runtime.runIfWaitingForDebugger', {}, child)
      }
      if (!this.frames.has(child)) {
        this.send('Target.detachFromTarget', { sessionId: child }, parent)
      }
    }
  }

  private emulate(sessionId: string | undefined): void {
    this.send(
      'Emulation.setEmulatedMedia',
      { features: [{ name: 'prefers-color-scheme', value: this.theme }] },
      sessionId
    )
  }

  /** Commands sent before a frame commits are queued and applied when it does. */
  private send(
    method: string,
    params: Record<string, unknown>,
    sessionId: string | undefined,
    report = false
  ): void {
    const fail = (error: unknown) => {
      if (!report) return
      const message = error instanceof Error ? error.message : String(error)
      console.warn(`[Electron] Frame color scheme unavailable: ${method} failed: ${message}`)
    }
    try {
      const pending =
        sessionId === undefined
          ? this.cdp.sendCommand(method, params)
          : this.cdp.sendCommand(method, params, sessionId)
      pending.catch(fail)
    } catch (error) {
      fail(error)
    }
  }
}

function deactivate(contents: FrameContents): void {
  const owner = owners.get(contents)
  if (!owner) return
  owners.delete(contents)
  owner.close()
}

/**
 * While a window shows MCP App views, emulates its resolved `prefers-color-scheme`
 * on the page and, through flattened auto-attach without pausing, on every
 * out-of-process iframe, where the query otherwise ignores `nativeTheme`.
 * Activation follows the renderer's first mount and last unmount; navigation, a
 * gone render process or destroyed contents deactivate. The emulated value must
 * equal `nativeTheme.shouldUseDarkColors`, so every resolved-theme change must
 * reach `syncMcpAppFrameColorScheme`.
 */
export function setMcpAppFrameColorSchemeActive(
  contents: FrameContents,
  active: boolean,
  theme: ResolvedWindowTheme
): void {
  if (!active) {
    deactivate(contents)
    return
  }
  if (owners.has(contents) || contents.isDestroyed()) return
  if (!watched.has(contents)) {
    watched.add(contents)
    const reset = () => deactivate(contents)
    contents.on('did-navigate', reset)
    contents.on('render-process-gone', reset)
    contents.on('destroyed', reset)
  }
  const owner = new FrameColorScheme(contents, contents.debugger, theme)
  if (owner.start()) owners.set(contents, owner)
}

/** Applies a newly resolved window theme to the page and its attached frames; inactive windows ignore it. */
export function syncMcpAppFrameColorScheme(
  contents: FrameContents,
  theme: ResolvedWindowTheme
): void {
  owners.get(contents)?.sync(theme)
}
