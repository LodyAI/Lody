import assert from 'node:assert/strict'
import test from 'node:test'
import {
  setMcpAppFrameColorSchemeActive,
  syncMcpAppFrameColorScheme
} from './mcp-app-frame-theme.ts'

/**
 * A product window whose DevTools endpoint keeps each flattened session's
 * resulting state. A new target starts paused only when its parent session
 * asked to wait for the debugger, and detaching it does not resume it here;
 * detaching the client resumes and clears everything, as Chromium does.
 */
const createWindow = ({ refuseAttach = false, throwingMethods = [] } = {}) => {
  const listeners = { message: new Set(), detach: new Set() }
  const lifecycle = new Map()
  const sessions = new Map()
  let clientAttached = false
  let destroyed = false
  const emit = (event, ...args) => {
    for (const listener of [...listeners[event]]) listener({}, ...args)
  }
  const dropClient = (reason) => {
    clientAttached = false
    for (const session of sessions.values()) {
      Object.assign(session, { attached: false, paused: false, scheme: null })
    }
    emit('detach', reason)
  }
  const cdp = {
    attach: (version) => {
      if (refuseAttach) throw new Error('Debugger is already attached to the target')
      if (clientAttached) throw new Error('Debugger is already attached to the target')
      assert.equal(version, '1.3')
      clientAttached = true
      sessions.set('', { type: 'page', attached: true, paused: false, scheme: null })
    },
    detach: () => {
      if (clientAttached) dropClient('target closed')
    },
    on: (event, listener) => listeners[event].add(listener),
    removeListener: (event, listener) => listeners[event].delete(listener),
    sendCommand: (method, params, sessionId = '') => {
      if (throwingMethods.includes(method) && sessionId !== '') throw new Error('target crashed')
      const session = sessions.get(sessionId)
      if (!clientAttached || !session?.attached) return Promise.reject(new Error('No session'))
      if (method === 'Emulation.setEmulatedMedia') {
        session.scheme =
          params.features.find((feature) => feature.name === 'prefers-color-scheme')?.value ?? null
      } else if (method === 'Target.setAutoAttach') {
        session.autoAttach = params
      } else if (method === 'Runtime.runIfWaitingForDebugger') {
        session.paused = false
      } else if (method === 'Target.detachFromTarget') {
        sessions.get(params.sessionId).attached = false
      }
      return Promise.resolve({})
    }
  }
  return {
    contents: {
      debugger: cdp,
      isDestroyed: () => destroyed,
      on: (event, listener) => {
        if (!lifecycle.has(event)) lifecycle.set(event, new Set())
        lifecycle.get(event).add(listener)
      }
    },
    sessions,
    clientAttached: () => clientAttached,
    listenerCount: () => listeners.message.size + listeners.detach.size,
    /** A new auto-attached target as Chromium reports it: URL not yet committed. */
    startTarget: (sessionId, type, parent = '', { waiting } = {}) => {
      const paused = waiting ?? sessions.get(parent).autoAttach.waitForDebuggerOnStart === true
      sessions.set(sessionId, { type, attached: true, paused, scheme: null })
      emit(
        'message',
        'Target.attachedToTarget',
        {
          sessionId,
          targetInfo: { type, targetId: sessionId, url: '' },
          waitingForDebugger: paused
        },
        parent
      )
      return sessions.get(sessionId)
    },
    emitLifecycle: (event) => {
      if (event === 'destroyed') destroyed = true
      for (const listener of lifecycle.get(event) ?? []) listener({})
    },
    /** Electron reports its own drop of the client, e.g. when the contents close. */
    dropClient
  }
}

void test('a window without MCP App views attaches nothing and ignores theme changes', () => {
  const window = createWindow()
  syncMcpAppFrameColorScheme(window.contents, 'dark')
  setMcpAppFrameColorSchemeActive(window.contents, false, 'dark')
  assert.equal(window.clientAttached(), false)
  assert.equal(window.sessions.size, 0)
})

void test('once active, out-of-process frames, including nested ones, get the window scheme without pausing and follow it', () => {
  const window = createWindow()
  setMcpAppFrameColorSchemeActive(window.contents, true, 'dark')
  assert.equal(window.sessions.get('').scheme, 'dark')
  assert.deepEqual(window.sessions.get('').autoAttach.filter, [
    { type: 'iframe', exclude: false },
    { exclude: true }
  ])

  const frame = window.startTarget('sandbox', 'iframe')
  const nested = window.startTarget('nested', 'iframe', 'sandbox')
  for (const session of [frame, nested]) {
    assert.deepEqual(
      { attached: session.attached, paused: session.paused, scheme: session.scheme },
      { attached: true, paused: false, scheme: 'dark' }
    )
  }

  syncMcpAppFrameColorScheme(window.contents, 'light')
  assert.deepEqual(
    [window.sessions.get('').scheme, frame.scheme, nested.scheme],
    ['light', 'light', 'light']
  )
})

void test('any other auto-attached target runs unchanged and is released', () => {
  const window = createWindow()
  setMcpAppFrameColorSchemeActive(window.contents, true, 'dark')
  const worker = window.startTarget('worker', 'worker')
  assert.deepEqual(
    { attached: worker.attached, paused: worker.paused, scheme: worker.scheme },
    { attached: false, paused: false, scheme: null }
  )
})

void test('a target that reports waiting for a debugger runs even when its emulation fails', () => {
  const window = createWindow({ throwingMethods: ['Emulation.setEmulatedMedia'] })
  setMcpAppFrameColorSchemeActive(window.contents, true, 'dark')
  const frame = window.startTarget('sandbox', 'iframe', '', { waiting: true })
  assert.deepEqual(
    { attached: frame.attached, paused: frame.paused },
    { attached: true, paused: false }
  )
})

void test('deactivation detaches the client, and a later activation starts from the current theme', () => {
  const window = createWindow()
  setMcpAppFrameColorSchemeActive(window.contents, true, 'dark')
  setMcpAppFrameColorSchemeActive(window.contents, true, 'dark')
  const frame = window.startTarget('sandbox', 'iframe')
  setMcpAppFrameColorSchemeActive(window.contents, false, 'dark')
  assert.equal(window.clientAttached(), false)
  assert.deepEqual(
    { attached: frame.attached, scheme: frame.scheme },
    { attached: false, scheme: null }
  )
  assert.equal(window.listenerCount(), 0)

  syncMcpAppFrameColorScheme(window.contents, 'light')
  assert.equal(window.clientAttached(), false)
  setMcpAppFrameColorSchemeActive(window.contents, true, 'light')
  assert.equal(window.sessions.get('').scheme, 'light')
})

void test('a new main-frame document, a gone renderer or destroyed contents deactivate the window', () => {
  for (const event of ['did-navigate', 'render-process-gone', 'destroyed']) {
    const window = createWindow()
    setMcpAppFrameColorSchemeActive(window.contents, true, 'dark')
    window.emitLifecycle(event)
    assert.equal(window.clientAttached(), false, event)
    assert.equal(window.listenerCount(), 0, event)
    if (event === 'destroyed') continue
    setMcpAppFrameColorSchemeActive(window.contents, true, 'dark')
    assert.equal(window.clientAttached(), true, event)
  }
})

void test('a refused attach, for example from another debugger, leaves the window untouched', () => {
  const window = createWindow({ refuseAttach: true })
  setMcpAppFrameColorSchemeActive(window.contents, true, 'dark')
  syncMcpAppFrameColorScheme(window.contents, 'light')
  assert.equal(window.sessions.size, 0)
  assert.equal(window.listenerCount(), 0)
})

void test('a closed target ends the session; any other drop re-establishes it once', () => {
  const closed = createWindow()
  setMcpAppFrameColorSchemeActive(closed.contents, true, 'dark')
  closed.dropClient('target closed')
  assert.equal(closed.clientAttached(), false)
  assert.equal(closed.listenerCount(), 0)

  const dropped = createWindow()
  setMcpAppFrameColorSchemeActive(dropped.contents, true, 'dark')
  dropped.dropClient('canceled_by_user')
  assert.equal(dropped.sessions.get('').scheme, 'dark')
  syncMcpAppFrameColorScheme(dropped.contents, 'light')
  assert.equal(dropped.sessions.get('').scheme, 'light')
  dropped.dropClient('canceled_by_user')
  assert.equal(dropped.clientAttached(), false)
  assert.equal(dropped.listenerCount(), 0)
})
