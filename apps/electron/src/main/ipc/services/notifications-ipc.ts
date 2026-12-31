import { ProductWindowIpcService } from '../product-window-ipc-service'
import { IpcMethod } from 'electron-ipc-decorator'
import type {
  DevicePairingNotificationLanguage,
  ShowSessionCompletionNotificationInput
} from '@lody/shared/electron-ipc'
import { SUPPORTED_LANGUAGES } from '@lody/shared/language'
import { getIpcServiceDeps } from '../ipc-service-deps'

const ALLOWED_DEVICE_PAIRING_LANGUAGES = new Set<string>([...SUPPORTED_LANGUAGES, 'zh'])

function isShowSessionCompletionNotificationInput(
  payload: unknown
): payload is ShowSessionCompletionNotificationInput {
  return (
    !!payload &&
    typeof payload === 'object' &&
    typeof (payload as ShowSessionCompletionNotificationInput).sessionId === 'string' &&
    typeof (payload as ShowSessionCompletionNotificationInput).title === 'string' &&
    typeof (payload as ShowSessionCompletionNotificationInput).body === 'string' &&
    ((payload as ShowSessionCompletionNotificationInput).allowWhileForeground === undefined ||
      typeof (payload as ShowSessionCompletionNotificationInput).allowWhileForeground === 'boolean')
  )
}

export class NotificationsIpc extends ProductWindowIpcService {
  static override readonly groupName = 'notifications'

  @IpcMethod()
  async getPermissionStatus() {
    return getIpcServiceDeps().notificationService.getPermissionStatus()
  }

  @IpcMethod()
  async requestPermission() {
    return getIpcServiceDeps().notificationService.requestPermission()
  }

  @IpcMethod()
  async openSystemSettings() {
    return await getIpcServiceDeps().notificationService.openSystemSettings()
  }

  private readonly pairingHints = new Map<string, number>()

  @IpcMethod()
  async showDevicePairingRequest(input: {
    requestId: string
    phone: boolean
    language: DevicePairingNotificationLanguage
  }) {
    if (
      !input ||
      typeof input.requestId !== 'string' ||
      !/^[0-9a-f]{32}$/.test(input.requestId) ||
      typeof input.phone !== 'boolean' ||
      typeof input.language !== 'string' ||
      !ALLOWED_DEVICE_PAIRING_LANGUAGES.has(input.language)
    )
      return { shown: false }
    const now = Date.now()
    for (const [id, expiry] of this.pairingHints) if (expiry <= now) this.pairingHints.delete(id)
    if (this.pairingHints.has(input.requestId) || this.pairingHints.size >= 10)
      return { shown: false }
    this.pairingHints.set(input.requestId, now + 600_000)
    return getIpcServiceDeps().notificationService.showDevicePairingRequest(
      input.phone ? 'phone' : 'computer',
      input.language
    )
  }

  @IpcMethod()
  async showSessionCompletion(payload: ShowSessionCompletionNotificationInput) {
    if (!isShowSessionCompletionNotificationInput(payload)) {
      return { shown: false, reason: 'invalid_payload' }
    }
    return await getIpcServiceDeps().notificationService.showSessionCompletion(payload)
  }
}
