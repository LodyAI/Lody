import {
  ACP_CAPABILITIES_REFRESH_CLIENT_BACKSTOP_MS,
  PROVIDER_RATE_LIMITS_REFRESH_CLIENT_BACKSTOP_MS
} from '@lody/shared/acp-startup-budget'
import type { LocalSessionControlRequest } from '@lody/shared/message'
import { SESSION_HISTORY_SUBSCRIPTION_TIMEOUT_MS } from '@lody/shared/message-schemas'

const REQUEST_TIMEOUT_MS = 10_000
const BOT_TRIGGER_NETWORK_TIMEOUT_MS = 30_000
const BINARY_INSTALL_TIMEOUT_MS = 300_000
const FILE_SEND_TIMEOUT_MS = 120_000

/** Bound each local control request according to the work it owns. */
export function resolveLocalSessionControlTimeoutMs(message: LocalSessionControlRequest): number {
  switch (message.type) {
    case 'session/history-subscription':
      return message.subscription.action === 'open'
        ? SESSION_HISTORY_SUBSCRIPTION_TIMEOUT_MS
        : REQUEST_TIMEOUT_MS
    case 'machine/provider-rate-limits-refresh':
      return PROVIDER_RATE_LIMITS_REFRESH_CLIENT_BACKSTOP_MS
    case 'machine/acp-capabilities-refresh':
      return ACP_CAPABILITIES_REFRESH_CLIENT_BACKSTOP_MS
    case 'machine/acp-authenticate':
    case 'machine/acp-binary-install':
      return BINARY_INSTALL_TIMEOUT_MS
    case 'session/image-prepare-local':
    case 'today/asset-store-local':
    case 'session/attachment-prepare':
    case 'session/file-send-local':
      return FILE_SEND_TIMEOUT_MS
    case 'session/bot-triggers':
      switch (message.action.kind) {
        case 'connection_test':
        case 'connection_upsert':
        case 'connection_pair_confirm':
        case 'run_now':
          return BOT_TRIGGER_NETWORK_TIMEOUT_MS
        case 'status':
        case 'upsert':
        case 'toggle':
        case 'delete':
        case 'set_policy':
        case 'connection_toggle':
        case 'connection_delete':
        case 'connection_unbind_identity':
        case 'connection_reset_context':
          return REQUEST_TIMEOUT_MS
        default: {
          const _exhaustive: never = message.action
          throw new Error(`Unhandled bot trigger action: ${String(_exhaustive)}`)
        }
      }
    case 'machine/dsh-providers':
    case 'session/create':
    case 'session/chat':
    case 'session/cancel':
    case 'session/settle-after-archive':
    case 'session/steer':
    case 'machine/status':
    case 'machine/ping':
    case 'machine/restart':
    case 'machine/upgrade':
    case 'machine/acp-binary-status':
    case 'session/image-upload':
    case 'session/file-upload':
    case 'session/image-resolve-local':
    case 'today/asset-resolve-local':
    case 'session/history-read':
    case 'session/history-write':
    case 'session/preview-candidate-report':
    case 'session/preview-create':
    case 'session/preview-revoke':
    case 'session/preview-status':
    case 'session/bot-diagnostics':
    case 'session/bot-requests':
      return REQUEST_TIMEOUT_MS
    default: {
      const exhaustive: never = message
      throw new Error(`Unhandled local session control request: ${String(exhaustive)}`)
    }
  }
}
