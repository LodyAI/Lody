import { productWindows } from '../window-state'
import { app, Notification, shell, type BrowserWindow } from 'electron'
import { resolveProcessMainWindowRuntimePolicy } from '../window-runtime-policy'
import type { DevicePairingNotificationLanguage } from '@lody/shared/electron-ipc'
import { normalizeSupportedLanguage, type SupportedLanguage } from '@lody/shared/language'
import type {
  OpenSystemNotificationSettingsResult,
  ShowSessionCompletionNotificationInput,
  ShowSessionCompletionNotificationResult
} from '../types'
import { formatUnknownError } from '../utils'
import { desktopInstallationProfile } from '../platform'
import {
  loadMacNotificationPermission,
  notificationPermission,
  notificationSettingsUrls
} from './notification-permission'
import { showNativeNotification } from './notification-delivery'

const DEVICE_PAIRING_COPY: Record<SupportedLanguage, { title: string; body: string }> = {
  en: {
    title: 'Device approval requested',
    body: 'Open Lody and compare the codes on both of your devices before authorizing.'
  },
  zh_CN: {
    title: '新设备请求授权',
    body: '打开 Lody，在你的两台设备上核对配对码后授权。'
  },
  zh_Hant: {
    title: '新裝置請求授權',
    body: '開啟 Lody，在你的兩台裝置上核對配對碼後再授權。'
  },
  ja: {
    title: '新しいデバイスから承認リクエスト',
    body: 'Lody を開き、両方のデバイスでコードを確認してから承認してください。'
  },
  ko: {
    title: '새 기기 승인 요청',
    body: 'Lody를 열고 두 기기의 코드를 비교한 후 승인하세요.'
  },
  es: {
    title: 'Solicitud de aprobación de dispositivo',
    body: 'Abre Lody y compara los códigos en ambos dispositivos antes de autorizar.'
  },
  fr: {
    title: 'Demande d’approbation d’appareil',
    body: 'Ouvrez Lody et comparez les codes sur vos deux appareils avant d’autoriser.'
  },
  ru: {
    title: 'Запрос на одобрение устройства',
    body: 'Откройте Lody и сравните коды на обоих устройствах перед подтверждением.'
  }
}

function focusWindow(window: BrowserWindow): void {
  if (!resolveProcessMainWindowRuntimePolicy(app.isPackaged).showWhenReady) {
    return
  }
  if (window.isMinimized()) {
    window.restore()
  }
  if (!window.isVisible()) {
    window.show()
  }
  window.focus()
}

export class NotificationService {
  private readonly activeNotifications = new Set<Notification>()

  constructor(private readonly getMainWindow: () => BrowserWindow | null) {}

  private readonly permissionHost = {
    platform: process.platform,
    appName: app.isPackaged ? desktopInstallationProfile.desktopProductName : 'Electron',
    isSupported: () => Notification.isSupported(),
    loadMac: () => loadMacNotificationPermission(app.isPackaged, app.getAppPath())
  }

  getPermissionStatus() {
    return notificationPermission(this.permissionHost, 'read')
  }

  requestPermission() {
    return notificationPermission(this.permissionHost, 'request')
  }

  async openSystemSettings(): Promise<OpenSystemNotificationSettingsResult> {
    const platform = process.platform
    const urls = notificationSettingsUrls(
      platform,
      app.isPackaged ? desktopInstallationProfile.desktopAppId : undefined
    )
    if (urls.length === 0) {
      return {
        opened: false,
        platform,
        error: `Unsupported platform: ${platform}`
      }
    }

    let lastError: string | undefined
    for (const target of urls) {
      try {
        await shell.openExternal(target)
        return { opened: true, platform, target }
      } catch (error) {
        lastError = formatUnknownError(error)
      }
    }

    return {
      opened: false,
      platform,
      error: lastError ?? 'Failed to open system notification settings'
    }
  }

  showQuitWarning(input: { title: string; body: string }): Promise<{ shown: boolean }> {
    if (!Notification.isSupported()) return Promise.resolve({ shown: false })
    return showNativeNotification(
      new Notification({ ...input, silent: true }),
      this.activeNotifications
    )
  }

  /** Discovery hint only: no device name, code, key, account or authorization. */
  async showDevicePairingRequest(
    language: DevicePairingNotificationLanguage
  ): Promise<{ shown: boolean }> {
    if (!Notification.isSupported() || [...productWindows].some((window) => window.isFocused()))
      return { shown: false }
    const copy = DEVICE_PAIRING_COPY[normalizeSupportedLanguage(language) ?? 'en']
    const notification = new Notification({
      title: copy.title,
      body: copy.body,
      silent: true
    })
    notification.on('click', () => {
      const window = this.getMainWindow()
      if (window && !window.isDestroyed()) focusWindow(window)
    })
    return showNativeNotification(notification, this.activeNotifications)
  }

  async showSessionCompletion(
    input: ShowSessionCompletionNotificationInput
  ): Promise<ShowSessionCompletionNotificationResult> {
    if (!Notification.isSupported()) {
      return { shown: false, reason: 'notification_not_supported' }
    }

    if (!input.allowWhileForeground && [...productWindows].some((window) => window.isFocused())) {
      return { shown: false, reason: 'app_foreground' }
    }
    const title = input.title.trim()
    const body = input.body.trim()
    if (!title || !body) {
      return { shown: false, reason: 'title_or_body_empty' }
    }

    const notification = new Notification({
      title,
      body
    })

    notification.on('click', () => {
      const mainWindow = this.getMainWindow()
      if (!mainWindow || mainWindow.isDestroyed()) {
        return
      }

      focusWindow(mainWindow)
      const contents = mainWindow.webContents
      if (!contents || contents.isDestroyed()) {
        return
      }

      contents.send('app.sessionCompletionClick', {
        sessionId: input.sessionId,
        workspaceSlug: input.workspaceSlug
      })
    })

    return await showNativeNotification(notification, this.activeNotifications)
  }
}
