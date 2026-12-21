import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { showNativeNotification } from './notification-delivery.ts'
import { notificationPermission, notificationSettingsUrls } from './notification-permission.ts'
import { resolveDesktopProfile } from '../desktop-channel.ts'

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
