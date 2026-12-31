import { productWindows } from '../window-state'
import { app, Notification, shell, type BrowserWindow } from 'electron'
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

type DevicePairingCopy = { title: string; body: string }

/** What the waiting device needs: a phone scans a code from here, a computer shows its own. */
const DEVICE_PAIRING_COPY: Record<
  SupportedLanguage,
  { phone: DevicePairingCopy; computer: DevicePairingCopy }
> = {
  en: {
    phone: {
      title: 'Did you just open Lody on a phone?',
      body: 'Click to show the code it needs.'
    },
    computer: {
      title: 'Did you just open Lody on a computer?',
      body: 'Click to type the code it shows.'
    }
  },
  zh_CN: {
    phone: {
      title: '你刚才是在手机上打开了 Lody 吗？',
      body: '点击即可显示手机需要的配对码。'
    },
    computer: {
      title: '你刚才是在电脑上打开了 Lody 吗？',
      body: '点击即可输入那台电脑显示的配对码。'
    }
  },
  zh_Hant: {
    phone: {
      title: '你剛剛是在手機上開啟 Lody 嗎？',
      body: '點擊即可顯示手機需要的配對碼。'
    },
    computer: {
      title: '你剛剛是在電腦上開啟 Lody 嗎？',
      body: '點擊即可輸入那台電腦顯示的配對碼。'
    }
  },
  ja: {
    phone: {
      title: '今、スマートフォンで Lody を開きましたか？',
      body: 'クリックすると、必要なコードが表示されます。'
    },
    computer: {
      title: '今、コンピューターで Lody を開きましたか？',
      body: 'クリックして、そこに表示されているコードを入力してください。'
    }
  },
  ko: {
    phone: {
      title: '방금 휴대전화에서 Lody를 여셨나요?',
      body: '클릭하면 휴대전화에 필요한 코드가 표시됩니다.'
    },
    computer: {
      title: '방금 컴퓨터에서 Lody를 여셨나요?',
      body: '클릭해서 그 컴퓨터에 표시된 코드를 입력하세요.'
    }
  },
  es: {
    phone: {
      title: '¿Acabas de abrir Lody en un teléfono?',
      body: 'Haz clic para mostrar el código que necesita.'
    },
    computer: {
      title: '¿Acabas de abrir Lody en un ordenador?',
      body: 'Haz clic para escribir el código que muestra.'
    }
  },
  fr: {
    phone: {
      title: 'Vous venez d’ouvrir Lody sur un téléphone ?',
      body: 'Cliquez pour afficher le code dont il a besoin.'
    },
    computer: {
      title: 'Vous venez d’ouvrir Lody sur un ordinateur ?',
      body: 'Cliquez pour saisir le code qu’il affiche.'
    }
  },
  ru: {
    phone: {
      title: 'Вы только что открыли Lody на телефоне?',
      body: 'Нажмите, чтобы показать нужный ему код.'
    },
    computer: {
      title: 'Вы только что открыли Lody на компьютере?',
      body: 'Нажмите, чтобы ввести код с его экрана.'
    }
  }
}

export class NotificationService {
  private readonly activeNotifications = new Set<Notification>()

  constructor(
    private readonly getTargetWindow: (options?: {
      workspaceSlug?: string | null
    }) => BrowserWindow | null,
    private readonly focusTargetWindow: (window: BrowserWindow) => void
  ) {}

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
    device: 'phone' | 'computer',
    language: DevicePairingNotificationLanguage
  ): Promise<{ shown: boolean }> {
    if (!Notification.isSupported() || [...productWindows].some((window) => window.isFocused()))
      return { shown: false }
    const copy = DEVICE_PAIRING_COPY[normalizeSupportedLanguage(language) ?? 'en'][device]
    const notification = new Notification({
      title: copy.title,
      body: copy.body,
      silent: true
    })
    notification.on('click', () => {
      const window = this.getTargetWindow()
      if (window && !window.isDestroyed()) this.focusTargetWindow(window)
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
      const targetWindow = this.getTargetWindow({ workspaceSlug: input.workspaceSlug })
      if (!targetWindow || targetWindow.isDestroyed()) {
        return
      }

      this.focusTargetWindow(targetWindow)
      const contents = targetWindow.webContents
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
