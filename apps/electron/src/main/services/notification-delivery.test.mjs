import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { showNativeNotification } from './notification-delivery.ts'
import { notificationPermission, notificationSettingsUrls } from './notification-permission.ts'
import { resolveDesktopProfile } from '../desktop-channel.ts'
import { extractRendererWorkspaceSlug, selectConversationWindow } from '../window-selection.ts'

void test('read stays passive and a grant or refusal survives subsequent requests for that Mac app', async () => {
  const nightly = resolveDesktopProfile({ platform: 'cloud' }, 'nightly')
  let permission = 'default'
  const host = {
    platform: 'darwin',
    appName: nightly.desktopProductName,
    isSupported: () => assert.fail('opening settings must not initialize the Electron presenter'),
    loadMac: () => ({
      getPermissionStatus: async () => permission,
      requestPermission: async () => (permission = 'granted')
    })
  }
  assert.deepEqual(await notificationPermission(host, 'read'), {
    supported: true,
    source: 'system',
    permission: 'default',
    appName: 'Lody Nightly'
  })
  assert.equal((await notificationPermission(host, 'request')).permission, 'granted')
  permission = 'denied'
  assert.equal((await notificationPermission(host, 'request')).permission, 'denied')
  assert.equal(permission, 'denied')
  const [app, pane] = notificationSettingsUrls('darwin', nightly.desktopAppId)
  assert.equal(
    app,
    'x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=ai.lody.desktop.nightly'
  )
  assert.equal(pane, 'x-apple.systempreferences:com.apple.Notifications-Settings.extension')
})

void test('an unreadable Mac permission is recoverable without substituting a Chromium grant', async () => {
  const host = {
    platform: 'darwin',
    appName: 'Lody',
    isSupported: () => true,
    loadMac: () => {
      throw new Error('failed to load the bridge')
    }
  }
  const unreadable = await notificationPermission(host, 'read')
  assert.deepEqual(unreadable, {
    supported: true,
    permission: 'default',
    source: 'system',
    appName: 'Lody',
    error: 'notification_permission_unavailable'
  })
  host.loadMac = () => ({ getPermissionStatus: async () => 'denied' })
  assert.equal((await notificationPermission(host, 'read')).permission, 'denied')
  assert.deepEqual(await notificationPermission({ ...host, platform: 'win32' }, 'read'), {
    supported: true,
    permission: 'default',
    source: 'renderer'
  })
})

void test('a stalled permission read releases the switch and never triggers a late request', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const pending = Promise.withResolvers()
  let permission = 'default'
  const host = {
    platform: 'darwin',
    appName: 'Lody',
    isSupported: () => true,
    loadMac: () => ({
      getPermissionStatus: () => pending.promise,
      requestPermission: async () => (permission = 'granted')
    })
  }
  const result = notificationPermission(host, 'request')
  t.mock.timers.tick(5_000)
  assert.equal((await result).error, 'notification_permission_unavailable')
  pending.resolve('default')
  assert.equal((await notificationPermission(host, 'read')).permission, 'default')
  assert.equal(permission, 'default')
})

class TestNotification extends EventEmitter {
  constructor(outcome) {
    super()
    this.outcome = outcome
  }

  show() {
    if (this.outcome instanceof Error) {
      throw this.outcome
    }
    if (this.outcome === 'shown') {
      this.emit('show', {})
      return
    }
    if (this.outcome === 'pending') {
      return
    }
    this.emit('failed', {}, this.outcome)
  }
}

void test('resolves only after Electron reports that the notification was shown', async () => {
  const notification = new TestNotification('pending')
  const activeNotifications = new Set()
  let settled = false
  const resultPromise = showNativeNotification(notification, activeNotifications).then((result) => {
    settled = true
    return result
  })

  await Promise.resolve()
  assert.equal(settled, false)
  assert.equal(activeNotifications.has(notification), true)
  notification.emit('show', {})

  assert.deepEqual(await resultPromise, { shown: true })
  assert.equal(activeNotifications.has(notification), true)
  assert.equal(notification.listenerCount('show'), 0)
  notification.emit('close')
  assert.equal(activeNotifications.size, 0)
})

void test('returns Electron notification delivery failures through IPC', async () => {
  const notification = new TestNotification('Unsigned applications cannot post notifications')
  const activeNotifications = new Set()

  assert.deepEqual(await showNativeNotification(notification, activeNotifications), {
    shown: false,
    reason: 'Unsigned applications cannot post notifications'
  })
  assert.equal(activeNotifications.size, 0)
})

void test('retains delivered notifications independently until clicked or dismissed', async () => {
  const activeNotifications = new Set()
  const first = new TestNotification('shown')
  const second = new TestNotification('shown')
  let selectedSession = null
  first.on('click', () => {
    selectedSession = 'session-1'
  })
  second.on('click', () => {
    selectedSession = 'session-2'
  })

  await showNativeNotification(first, activeNotifications)
  await showNativeNotification(second, activeNotifications)
  assert.deepEqual([...activeNotifications], [first, second])

  first.emit('click')
  assert.equal(selectedSession, 'session-1')
  assert.deepEqual([...activeNotifications], [second])
  first.emit('close')
  assert.deepEqual([...activeNotifications], [second])

  second.emit('click')
  assert.equal(selectedSession, 'session-2')
  assert.equal(activeNotifications.size, 0)
})

void test('extracts workspace slugs across packaged, devbar, and dev renderer URLs', () => {
  assert.equal(
    extractRendererWorkspaceSlug(
      'file:///Applications/Lody.app/Contents/Resources/app.asar/out/renderer/index.html#/acme/sessions/ses_1?tab=session:ses_1'
    ),
    'acme'
  )
  assert.equal(
    extractRendererWorkspaceSlug('http://localhost:5173/devbar.html#/team%20one/sessions/ses_2'),
    'team one'
  )
  assert.equal(
    extractRendererWorkspaceSlug('http://localhost:5173/local/sessions/ses_3?window=session'),
    'local'
  )
  assert.equal(extractRendererWorkspaceSlug('file:///tmp/index.html'), null)
  assert.equal(extractRendererWorkspaceSlug('http://localhost:5173/'), null)
  assert.equal(extractRendererWorkspaceSlug('file:///tmp/index.html#/%E0%A4%A/sessions/1'), null)
})

void test('reuses visible conversation windows instead of surfacing a hidden or minimized main window', () => {
  const hiddenMain = { id: 'main' }
  const fullscreenAux = { id: 'aux-fullscreen' }
  const selected = selectConversationWindow(
    [
      {
        window: hiddenMain,
        destroyed: false,
        visible: false,
        minimized: false,
        isMain: true,
        lastFocusedSeq: 10,
        workspaceSlug: 'acme'
      },
      {
        window: fullscreenAux,
        destroyed: false,
        visible: true,
        minimized: false,
        isMain: false,
        lastFocusedSeq: 5,
        workspaceSlug: 'acme'
      }
    ],
    { workspaceSlug: 'acme' }
  )
  assert.equal(selected, fullscreenAux)

  const minimizedMain = { id: 'main-min' }
  assert.equal(
    selectConversationWindow([
      {
        window: minimizedMain,
        destroyed: false,
        visible: true,
        minimized: true,
        isMain: true,
        lastFocusedSeq: 20,
        workspaceSlug: 'acme'
      },
      {
        window: fullscreenAux,
        destroyed: false,
        visible: true,
        minimized: false,
        isMain: false,
        lastFocusedSeq: 1,
        workspaceSlug: 'acme'
      }
    ]),
    fullscreenAux
  )
})

void test('prefers matching workspace and most recently focused visible window, then falls back cleanly', () => {
  const mainAcme = { id: 'main-acme' }
  const auxAcme = { id: 'aux-acme' }
  const auxTeam = { id: 'aux-team' }

  // Same workspace: most recently focused visible window wins.
  assert.equal(
    selectConversationWindow(
      [
        {
          window: mainAcme,
          destroyed: false,
          visible: true,
          minimized: false,
          isMain: true,
          lastFocusedSeq: 2,
          workspaceSlug: 'acme'
        },
        {
          window: auxAcme,
          destroyed: false,
          visible: true,
          minimized: false,
          isMain: false,
          lastFocusedSeq: 7,
          workspaceSlug: 'acme'
        }
      ],
      { workspaceSlug: 'acme' }
    ),
    auxAcme
  )

  // Cross workspace: matching visible workspace wins over a more recently focused other workspace.
  assert.equal(
    selectConversationWindow(
      [
        {
          window: mainAcme,
          destroyed: false,
          visible: true,
          minimized: false,
          isMain: true,
          lastFocusedSeq: 9,
          workspaceSlug: 'acme'
        },
        {
          window: auxTeam,
          destroyed: false,
          visible: true,
          minimized: false,
          isMain: false,
          lastFocusedSeq: 3,
          workspaceSlug: 'team'
        }
      ],
      { workspaceSlug: 'team' }
    ),
    auxTeam
  )

  // All windows hidden: fall back to the primary window.
  assert.equal(
    selectConversationWindow([
      {
        window: mainAcme,
        destroyed: false,
        visible: false,
        minimized: false,
        isMain: true,
        lastFocusedSeq: 1,
        workspaceSlug: 'acme'
      },
      {
        window: auxAcme,
        destroyed: false,
        visible: false,
        minimized: false,
        isMain: false,
        lastFocusedSeq: 8,
        workspaceSlug: 'acme'
      }
    ]),
    mainAcme
  )

  // Destroyed windows are ignored; empty list returns null.
  assert.equal(
    selectConversationWindow([
      {
        window: mainAcme,
        destroyed: true,
        visible: true,
        minimized: false,
        isMain: true,
        lastFocusedSeq: 5,
        workspaceSlug: 'acme'
      }
    ]),
    null
  )
})
