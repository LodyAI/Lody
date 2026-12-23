import { createRequire } from 'node:module'
import { join } from 'node:path'
import type {
  GetNotificationPermissionStatusResult,
  NotificationPermissionState
} from '../types.ts'

export interface MacNotificationPermission {
  getPermissionStatus(): Promise<NotificationPermissionState>
  requestPermission(): Promise<NotificationPermissionState>
}

export function loadMacNotificationPermission(packaged: boolean, appPath: string) {
  const directory = packaged ? process.resourcesPath : join(appPath, 'native/notifications/build')
  const file = join(directory, 'notification_permission.node')
  return createRequire(file)(file) as MacNotificationPermission
}

// A stalled system service must not leave Preferences stuck behind a spinner.
// Give interactive consent its own budget. Losing the wait never grants access.
async function waitForPermission(
  operation: Promise<NotificationPermissionState>,
  timeoutMs: number
): Promise<NotificationPermissionState> {
  let timeout: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error('Notification permission timed out')),
          timeoutMs
        )
      })
    ])
  } finally {
    clearTimeout(timeout)
  }
}

// Notification.isSupported() can initialize Electron's macOS presenter and
// trigger its authorization request. Reading preferences must stay passive.
export async function notificationPermission(
  host: {
    platform: NodeJS.Platform
    appName: string
    isSupported: () => boolean
    loadMac: () => MacNotificationPermission
  },
  action: 'read' | 'request'
): Promise<GetNotificationPermissionStatusResult> {
  if (host.platform !== 'darwin') {
    return { supported: host.isSupported(), permission: 'default', source: 'renderer' }
  }
  const status = { supported: true, source: 'system' as const, appName: host.appName }
  try {
    const binding = host.loadMac()
    const current = await waitForPermission(binding.getPermissionStatus(), 5_000)
    const permission =
      action === 'request' && current === 'default'
        ? await waitForPermission(binding.requestPermission(), 60_000)
        : current
    return { ...status, permission }
  } catch {
    // Chromium may grant the product page even when macOS denies the application.
    // Keep System Settings accessible if the native query itself failed.
    return { ...status, permission: 'default', error: 'notification_permission_unavailable' }
  }
}

export function notificationSettingsUrls(platform: NodeJS.Platform, appId?: string): string[] {
  if (platform === 'darwin') {
    const pane = 'x-apple.systempreferences:com.apple.Notifications-Settings.extension'
    return [
      ...(appId ? [`${pane}?id=${encodeURIComponent(appId)}`] : []),
      pane,
      'x-apple.systempreferences:com.apple.preference.notifications'
    ]
  }
  return platform === 'win32' ? ['ms-settings:notifications'] : []
}
