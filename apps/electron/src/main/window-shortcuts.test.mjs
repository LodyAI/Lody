import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { createWindowShortcutController, toPassthroughMenuTemplate } from './window-shortcuts.ts'

function createFakeWindow() {
  const win = new EventEmitter()
  const webContents = new EventEmitter()
  let destroyed = false
  let devToolsToggles = 0
  webContents.isDestroyed = () => destroyed
  webContents.toggleDevTools = () => {
    devToolsToggles += 1
  }
  win.webContents = webContents
  win.isDestroyed = () => destroyed
  win.closeNow = () => {
    destroyed = true
    win.emit('closed')
  }
  win.devToolsToggles = () => devToolsToggles
  return win
}

function keyDown(overrides = {}) {
  return {
    type: 'keyDown',
    key: 'r',
    code: 'KeyR',
    meta: false,
    control: false,
    alt: false,
    shift: false,
    isAutoRepeat: false,
    ...overrides
  }
}

function dispatchInput(window, input) {
  let prevented = false
  window.webContents.emit('before-input-event', { preventDefault: () => (prevented = true) }, input)
  return prevented
}

void test('docked preview focus passes through reload/F12, exits on plain Escape, and recovers on crash or main-frame navigation', () => {
  const app = new EventEmitter()
  const main = createFakeWindow()
  let focused = main
  const reloads = []
  const exits = []
  const modes = []

  const controller = createWindowShortcutController()
  controller.subscribeActiveMenuMode((mode) => modes.push(mode))
  controller.install(app, {
    getFocusedWindow: () => focused,
    isDev: true,
    platform: 'darwin',
    onReload: (w, opts) => reloads.push([w, opts.ignoreCache]),
    onDockedFocusExit: (w) => exits.push(w)
  })
  app.emit('browser-window-created', {}, main)
  app.emit('browser-window-focus', {}, main)

  assert.equal(dispatchInput(main, keyDown({ meta: true })), true)
  assert.equal(dispatchInput(main, keyDown({ key: 'F12', code: 'F12' })), true)
  assert.equal(reloads.length, 1)
  assert.equal(main.devToolsToggles(), 1)

  controller.setDockedRendererFocus(main, true)
  assert.equal(controller.getActiveMenuMode(), 'passthrough')
  assert.equal(dispatchInput(main, keyDown({ meta: true })), false)
  assert.equal(dispatchInput(main, keyDown({ key: 'F12', code: 'F12' })), false)
  assert.equal(reloads.length, 1)
  assert.equal(main.devToolsToggles(), 1)

  assert.equal(dispatchInput(main, keyDown({ key: 'Escape', code: 'Escape' })), true)
  assert.equal(exits.length, 1)
  assert.equal(controller.getActiveMenuMode(), 'normal')
  assert.equal(dispatchInput(main, keyDown({ meta: true, shift: true })), true)
  assert.deepEqual(reloads.at(-1), [main, true])

  // Same-document and subframe navigation keep docked focus; main-frame navigation and crash clear it.
  controller.setDockedRendererFocus(main, true)
  main.webContents.emit('did-start-navigation', {}, 'https://app/#hash', true, true)
  main.webContents.emit('did-start-navigation', {}, 'http://127.0.0.1:5173/', false, false)
  assert.equal(controller.getActiveMenuMode(), 'passthrough')
  main.webContents.emit('did-start-navigation', {}, 'https://app/next', false, true)
  assert.equal(controller.getActiveMenuMode(), 'normal')

  controller.setDockedRendererFocus(main, true)
  main.webContents.emit('render-process-gone')
  assert.equal(controller.getActiveMenuMode(), 'normal')
  assert.deepEqual(modes, [
    'passthrough',
    'normal',
    'passthrough',
    'normal',
    'passthrough',
    'normal'
  ])
})

void test('detached passthrough windows keep Escape native, reject docked leases, and sync menu mode across focus changes', () => {
  const app = new EventEmitter()
  const main = createFakeWindow()
  const detached = createFakeWindow()
  let focused = main
  const modes = []

  const controller = createWindowShortcutController()
  controller.subscribeActiveMenuMode((mode) => modes.push(mode))
  controller.install(app, {
    getFocusedWindow: () => focused,
    isDev: true,
    platform: 'darwin',
    onReload: () => {
      throw new Error('detached passthrough window should not reload shell')
    },
    onDockedFocusExit: () => {
      throw new Error('detached passthrough window should not intercept Escape')
    }
  })
  app.emit('browser-window-created', {}, main)
  app.emit('browser-window-created', {}, detached)
  controller.markPassthroughWindow(detached)

  assert.equal(
    controller.acquirePublicBrowserFocus(detached, 'pub-1', () => {}),
    null
  )
  assert.equal(
    controller.tryExitDockedFocusOnInput(detached, keyDown({ key: 'Escape', code: 'Escape' })),
    false
  )

  focused = detached
  app.emit('browser-window-focus', {}, detached)
  assert.equal(controller.getActiveMenuMode(), 'passthrough')
  assert.equal(dispatchInput(detached, keyDown({ key: 'Escape', code: 'Escape' })), false)
  assert.equal(dispatchInput(detached, keyDown({ meta: true })), false)
  assert.equal(dispatchInput(detached, keyDown({ key: 'F12', code: 'F12' })), false)

  focused = null
  app.emit('browser-window-blur')
  assert.equal(controller.getActiveMenuMode(), 'normal')

  focused = detached
  app.emit('browser-window-focus', {}, detached)
  detached.closeNow()
  focused = main
  app.emit('browser-window-focus', {}, main)
  assert.equal(controller.getActiveMenuMode(), 'normal')
  assert.deepEqual(modes, ['passthrough', 'normal', 'passthrough', 'normal'])
})

void test('docked public browser focus leases revoke on Escape exit and stay active across overlapping sources', () => {
  const app = new EventEmitter()
  const main = createFakeWindow()
  const controller = createWindowShortcutController()
  controller.install(app, {
    getFocusedWindow: () => main,
    isDev: false,
    platform: 'linux',
    onReload: () => {},
    onDockedFocusExit: () => {}
  })
  app.emit('browser-window-created', {}, main)
  app.emit('browser-window-focus', {}, main)

  let revokedCount = 0
  const lease = controller.acquirePublicBrowserFocus(main, 'pub-1', () => {
    revokedCount += 1
  })
  assert.ok(lease)
  controller.setDockedRendererFocus(main, true)
  controller.setDockedRendererFocus(main, false)
  assert.equal(controller.getActiveMenuMode(), 'passthrough')

  assert.equal(
    controller.tryExitDockedFocusOnInput(main, keyDown({ key: 'Escape', code: 'Escape' })),
    true
  )
  assert.equal(revokedCount, 1)
  assert.equal(controller.getActiveMenuMode(), 'normal')
  // Releasing an already-revoked lease is a no-op.
  lease.release()
  assert.equal(revokedCount, 1)
})

void test('toPassthroughMenuTemplate removes conflicting macOS/cross-platform accelerators while preserving close, app, and edit roles', () => {
  const clicked = []
  const makeAction = (name) => ({
    label: name,
    click: () => {
      clicked.push(name)
    }
  })
  const roleActions = {
    toggleDevTools: makeAction('Toggle Developer Tools'),
    resetZoom: makeAction('Actual Size'),
    zoomIn: makeAction('Zoom In'),
    zoomOut: makeAction('Zoom Out'),
    togglefullscreen: makeAction('Toggle Full Screen'),
    minimize: makeAction('Minimize')
  }
  const normalTemplate = [
    {
      label: 'Lody',
      submenu: [
        { label: 'Settings', accelerator: 'CmdOrCtrl+,', registerAccelerator: false },
        { role: 'hide' },
        { role: 'quit' }
      ]
    },
    {
      label: 'File',
      submenu: [
        { label: 'Open Project', accelerator: 'CmdOrCtrl+O' },
        { label: 'New Session', accelerator: 'CmdOrCtrl+N' },
        { label: 'Close', accelerator: 'CmdOrCtrl+W' }
      ]
    },
    {
      label: 'Edit',
      submenu: [{ role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }]
    },
    {
      label: 'View',
      submenu: [
        { label: 'Reload', accelerator: 'CmdOrCtrl+R' },
        { label: 'Force Reload', accelerator: 'CmdOrCtrl+Shift+R' },
        { role: 'toggleDevTools' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { role: 'togglefullscreen' }
      ]
    },
    {
      label: 'Window',
      submenu: [{ role: 'minimize' }, { role: 'zoom' }]
    }
  ]

  const passthrough = toPassthroughMenuTemplate(normalTemplate, roleActions)
  const itemsByMenu = Object.fromEntries(passthrough.map((m) => [m.label, m.submenu]))

  assert.equal('accelerator' in itemsByMenu.Lody[0], false)
  assert.equal('registerAccelerator' in itemsByMenu.Lody[0], false)
  assert.deepEqual(
    itemsByMenu.Lody.slice(1).map((i) => i.role),
    ['hide', 'quit']
  )

  assert.equal('accelerator' in itemsByMenu.File[0], false)
  assert.equal('accelerator' in itemsByMenu.File[1], false)
  assert.equal(itemsByMenu.File[2].accelerator, 'CmdOrCtrl+W')

  assert.deepEqual(
    itemsByMenu.Edit.map((i) => i.role),
    ['copy', 'paste', 'selectAll']
  )

  assert.equal('accelerator' in itemsByMenu.View[0], false)
  assert.equal('accelerator' in itemsByMenu.View[1], false)
  for (const replaced of [...itemsByMenu.View.slice(2), itemsByMenu.Window[0]]) {
    assert.equal('role' in replaced, false)
    assert.equal('accelerator' in replaced, false)
    replaced.click()
  }
  assert.deepEqual(clicked, [
    'Toggle Developer Tools',
    'Actual Size',
    'Zoom In',
    'Zoom Out',
    'Toggle Full Screen',
    'Minimize'
  ])
  assert.equal(itemsByMenu.Window[1].role, 'zoom')
})
