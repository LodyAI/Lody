import http from 'node:http'
import net from 'node:net'
import { randomUUID } from 'node:crypto'
import {
  tryReadLocalDaemonRunFile,
  type LocalDaemonRunFile
} from '@lody/shared/node/local-daemon-run-file'
import { nodeProcessLive } from '@lody/shared/node/process'
import {
  TerminalClientMessageSchema,
  type TerminalServerEvent
} from '@lody/shared/terminal-protocol'
import {
  formatTerminalErrorMessage,
  getTerminalEventId,
  isTerminalResponseEvent,
  LOCAL_TERMINAL_REQUEST_TIMEOUT_MS,
  LocalDataPlaneChannel,
  LocalTerminalChannel,
  parseDataPlaneClientMessage
} from './services/local-socket-channels'
import {
  APP_PROTOCOL_VERSION,
  APP_SERVER_PORT_MAX_QUEUE_BYTES,
  APP_SERVER_PORT_MAX_QUEUE_MESSAGES,
  CANONICAL_UI_CLIENT_NOTIFICATIONS,
  CANONICAL_UI_CONTROL_METHODS,
  CANONICAL_UI_REQUEST_METHODS,
  CreditChannel,
  JSONRPC_ERROR_CODES,
  JSONRPC_VERSION,
  LOCAL_WORKSPACES_SCOPE,
  MAX_CONTROL_MESSAGE_BYTES,
  METHOD_ADMISSION_DECIDE,
  METHOD_AGENT_DELETE,
  METHOD_AGENT_RENAME,
  METHOD_AGENT_SELECT_SESSION_MODEL,
  METHOD_ATTACHMENT_CANCEL,
  METHOD_ATTACHMENT_STAGE,
  METHOD_AUTH_CANCEL,
  METHOD_AUTH_RETRY,
  METHOD_AUTH_SIGN_OUT,
  METHOD_AUTH_START,
  METHOD_AUTOMATION_CANCEL,
  METHOD_AUTOMATION_CONFIGURE,
  METHOD_CALL_CANCEL,
  METHOD_CATALOG_CREATE,
  METHOD_CATALOG_DELETE,
  METHOD_CATALOG_UPDATE,
  METHOD_CLIENT_EXECUTE,
  METHOD_DESKTOP_WORKSPACE_EVENT,
  METHOD_DOC_CLOSE,
  METHOD_DOC_EDIT,
  METHOD_DOC_OPEN,
  METHOD_DOC_READ,
  METHOD_DRAFT_CLEAR,
  METHOD_DRAFT_SAVE,
  METHOD_INITIALIZE,
  METHOD_INITIALIZED,
  METHOD_INPUT_ABANDON,
  METHOD_INPUT_RETRY,
  METHOD_INPUT_SUBMIT,
  METHOD_INTERACTION_RESPOND,
  METHOD_LEDGER_AUDIT,
  METHOD_LEDGER_COMPARE,
  METHOD_MACHINE_PING,
  METHOD_MACHINE_RESOLVE_CONFLICTS,
  METHOD_MACHINE_RESTART,
  METHOD_MACHINE_SAMPLE,
  METHOD_MACHINE_UPGRADE,
  METHOD_NAVIGATION_MOVE_SECTION,
  METHOD_NAVIGATION_MOVE_SESSION,
  METHOD_PAIRING_START,
  METHOD_PLUGIN_INVOKE,
  METHOD_PROJECT_ADD,
  METHOD_PROJECT_ARCHIVE,
  METHOD_PROJECT_ENABLE,
  METHOD_PROJECT_REMOVE,
  METHOD_PROJECT_STOP,
  METHOD_PROPOSAL_DECIDE,
  METHOD_PROVIDER_AUTHENTICATE,
  METHOD_PROVIDER_INSTALL,
  METHOD_PROVIDER_PROBE,
  METHOD_QUEUE_EDIT,
  METHOD_QUEUE_MOVE,
  METHOD_QUEUE_PROMOTE,
  METHOD_QUEUE_WITHDRAW,
  METHOD_SCHEDULE_RUN,
  METHOD_SCHEDULE_SAVE,
  METHOD_SCOPE_INVALIDATED,
  METHOD_SESSION_ACKNOWLEDGE_FAILURE,
  METHOD_SESSION_BATCH,
  METHOD_SESSION_CREATE,
  METHOD_SESSION_CREATE_TAB,
  METHOD_SESSION_DELETE,
  METHOD_SESSION_EDIT_AND_RESEND,
  METHOD_SESSION_FORK,
  METHOD_SESSION_GOAL,
  METHOD_SESSION_MARK_READ,
  METHOD_SESSION_MARK_UNREAD,
  METHOD_SESSION_NEW_CHILD,
  METHOD_SESSION_RENAME,
  METHOD_SESSION_RETRY_SYNC,
  METHOD_SESSION_SET_ARCHIVED,
  METHOD_SESSION_SET_COLLABORATION_STOPPED,
  METHOD_SESSION_SET_PARENT,
  METHOD_SESSION_SET_PINNED,
  METHOD_SESSION_SET_STATUS,
  METHOD_SESSION_SET_TAB_CLOSED,
  METHOD_SESSION_SUGGEST_TITLE,
  METHOD_SESSION_TERMINATE,
  METHOD_SESSION_UNDO_STATUS,
  METHOD_SETTINGS_CHANGE,
  METHOD_SHARE_PUBLISH,
  METHOD_SURFACE_UPDATE,
  METHOD_TURN_STOP,
  METHOD_VIEW_ACK,
  METHOD_VIEW_CHANGED,
  METHOD_VIEW_READ,
  METHOD_VIEW_WATCH,
  METHOD_WATCH_CLOSE,
  METHOD_WORKSPACE_ATTACH,
  METHOD_WORKSPACE_CREATE,
  METHOD_WORKSPACE_DETACH,
  METHOD_WORKSPACE_RECONNECT,
  METHOD_WORKSPACE_SELECT,
  WINDOW_CONNECTION_LOST,
  WireFrameReassembler,
  WireFrameStreamDecoder,
  WireSeqAckWindow,
  assertLocalPipeEndpoint,
  createControlWireFrame,
  decodeWireText,
  encodeWireFrame,
  encodeWireText,
  extractPipeIpcPath,
  isValidRequestId,
  measurePortMessageBytes,
  parsePortClientMessage,
  splitIntoWireChunks,
  type AppServerPortServerMessage,
  type AppServerWindowScope,
  type InitializeParams,
  type InitializeResult,
  type InitializedNotification,
  type JsonRpcError,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type RequestId,
  type WireFrame
} from '@lody/shared/app-server-wire'

export { assertLocalPipeEndpoint }

declare const __LODY_NEXT_BUILD__: boolean
declare const __LODY_NEXT_CLOUD_BUILD__: boolean
const nextBuild = typeof __LODY_NEXT_BUILD__ !== 'undefined' && __LODY_NEXT_BUILD__ === true
const nextCloudBuild =
  typeof __LODY_NEXT_CLOUD_BUILD__ !== 'undefined' && __LODY_NEXT_CLOUD_BUILD__ === true

// The Rust directory and its window-bound readers own scope and session checks.
const NEXT_CLOUD_NO_WORKSPACE_OPS = new Set<string>([
  'list',
  'close',
  'historyClose',
  'accountProfile'
])
const NEXT_CLOUD_REQUIRED_WORKSPACE_OPS = new Set<string>([
  'accountEntitlement',
  'accountUsage',
  'reconnect',
  'open',
  'sessions',
  'sessionsWait',
  'history',
  'historyWait',
  'inputState',
  'inputSubmit',
  'inputReceipt',
  'turnStop',
  'createOptions',
  'createSubmit',
  'createReceipt',
  'encryptedStatus',
  'encryptedReceive',
  'encryptedOpen',
  'encryptedWait',
  'pairStart',
  'pairCheck',
  'pairCancel',
  'pairInspect'
])
const NEXT_CLOUD_OPTIONAL_WORKSPACE_OPS = new Set<string>(['status'])

export const BRIDGE_PARENT_WATCHDOG_INTERVAL_MS = 5_000

export interface BridgeMessagePort {
  on(event: 'message', listener: (event: { data: unknown }) => void): unknown
  on(event: 'close', listener: () => void): unknown
  postMessage(message: AppServerPortServerMessage): void
  start(): void
  close(): void
}

export interface BridgeParentPort {
  on(
    event: 'message',
    listener: (event: { data: unknown; ports?: readonly BridgeMessagePort[] }) => void
  ): unknown
  postMessage(message: BridgeToMainMessage): void
}

export interface BridgeSocket {
  writableNeedDrain?: boolean
  write(chunk: Uint8Array): boolean
  pause(): void
  resume(): void
  end(): void
  destroy(error?: Error): void
  on(event: 'data', listener: (chunk: Uint8Array) => void): unknown
  on(event: 'close', listener: (hadError: boolean) => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
  once(event: 'connect', listener: () => void): unknown
  once(event: 'drain', listener: () => void): unknown
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown
}

export type MainToBridgeMessage =
  | {
      type: 'bridge:configure'
      endpoint: string
      uiToken: string
      clientInstanceId?: string
      daemonRunFilePath?: string
      fallbackTerminalSocketPath?: string
      localAgentEnabled?: boolean
      accountEpoch: number
      workspaceEpoch: number
    }
  | {
      type: 'bridge:data-plane-control'
      enabled?: boolean
      wake?: boolean
    }
  | {
      type: 'attach-window'
      windowId: number
      portLeaseId?: string
      scope: AppServerWindowScope
    }
  | {
      type: 'detach-window'
      windowId: number
      portLeaseId?: string
      reason?: string
    }
  | {
      type: 'bridge:access-fence'
      accountEpoch: number
      workspaceEpoch: number
      reason?: string
      workspaceId?: string
    }
  | {
      type: 'bridge:shutdown'
    }

export type BridgeToMainMessage =
  | {
      type: 'bridge:ipc-ready'
    }
  | {
      type: 'bridge:ready'
      connectionEpoch: number
      assignedConnectionId: string
    }
  | {
      type: 'bridge:fatal'
      code: string
      message: string
    }
  | {
      type: 'bridge:disconnected'
      reason: string
    }
  | {
      type: 'bridge:window-ready'
      windowId: number
      portLeaseId: string
      connectionEpoch: number
      assignedConnectionId: string
    }
  | {
      type: 'bridge:window-disconnected'
      windowId: number
      portLeaseId: string
      reason: string
    }
  | {
      type: 'bridge:access-fence-applied'
      accountEpoch: number
      workspaceEpoch: number
      fencedWindowIds: number[]
      workspaceId?: string
      reason?: string
    }

export const METHOD_TERMINAL_LIST = 'terminal/list' as const
export const METHOD_TERMINAL_OPEN = 'terminal/open' as const
export const METHOD_TERMINAL_ATTACH = 'terminal/attach' as const
export const METHOD_TERMINAL_INPUT = 'terminal/input' as const
export const METHOD_TERMINAL_RESIZE = 'terminal/resize' as const
export const METHOD_TERMINAL_CLOSE = 'terminal/close' as const
export const METHOD_TERMINAL_CLOSE_SESSION = 'terminal/close-session' as const
export const METHOD_TERMINAL_EVENT = 'terminal/event' as const
export const METHOD_LOCAL_PROJECT_READ = 'local-project/read' as const
export const METHOD_LORO_IS_CONNECTED = 'loro/is-connected' as const
export const METHOD_LORO_SUBSCRIBE = 'loro/subscribe' as const
export const METHOD_LORO_SEND = 'loro/send' as const
export const METHOD_LORO_EVENT = 'loro/event' as const
export const METHOD_LORO_STATUS = 'loro/status' as const

export const ALLOWED_READ_ONLY_PROJECT_CONTROL_TYPES = new Set<string>([
  'local-project/git-state',
  'local-project/list-branches',
  'local-project/list-files',
  'local-project/list-dir',
  'local-project/read-file',
  'local-project/search-files',
  'worktree/list-files',
  'worktree/read-file'
])

const LOCAL_PROJECT_READ_TIMEOUT_MS = 30_000
const LOCAL_PROJECT_LIST_TIMEOUT_MS = 60_000
const LOCAL_IPC_MAX_BODY_BYTES = 16 * 1024 * 1024

const LEGACY_ALLOWED_UI_METHODS = new Set<string>([
  METHOD_CLIENT_EXECUTE,
  ...CANONICAL_UI_REQUEST_METHODS,
  METHOD_TERMINAL_LIST,
  METHOD_TERMINAL_OPEN,
  METHOD_TERMINAL_ATTACH,
  METHOD_TERMINAL_INPUT,
  METHOD_TERMINAL_RESIZE,
  METHOD_TERMINAL_CLOSE,
  METHOD_TERMINAL_CLOSE_SESSION,
  METHOD_LOCAL_PROJECT_READ,
  METHOD_LORO_IS_CONNECTED,
  METHOD_LORO_SUBSCRIBE,
  METHOD_LORO_SEND
])

// Desktop Next has no renderer-owned replica, terminal socket, or direct
// local-project read channel. Calls use canonical top-level methods or closed `next*` actions during transition.
const NEXT_ALLOWED_UI_METHODS = new Set<string>([
  METHOD_CLIENT_EXECUTE,
  ...CANONICAL_UI_REQUEST_METHODS
])

const U32_ID_REQUIRED_METHODS = new Set<string>([
  METHOD_VIEW_WATCH,
  METHOD_WATCH_CLOSE,
  METHOD_CALL_CANCEL
])

const WORKSPACE_SCOPED_CANONICAL_METHODS = new Set<string>([
  METHOD_SESSION_CREATE,
  METHOD_SESSION_RENAME,
  METHOD_SESSION_SET_ARCHIVED,
  METHOD_SESSION_SET_PINNED,
  METHOD_SESSION_DELETE,
  METHOD_SESSION_BATCH,
  METHOD_SESSION_CREATE_TAB,
  METHOD_SESSION_NEW_CHILD,
  METHOD_NAVIGATION_MOVE_SESSION,
  METHOD_NAVIGATION_MOVE_SECTION,
  METHOD_SETTINGS_CHANGE,
  METHOD_SCHEDULE_SAVE,
  METHOD_SCHEDULE_RUN,
  METHOD_AUTOMATION_CONFIGURE,
  METHOD_AUTOMATION_CANCEL,
  METHOD_PROVIDER_INSTALL,
  METHOD_PROVIDER_PROBE,
  METHOD_PROVIDER_AUTHENTICATE,
  METHOD_CATALOG_CREATE,
  METHOD_CATALOG_UPDATE,
  METHOD_CATALOG_DELETE,
  METHOD_PROJECT_ADD,
  METHOD_PROJECT_REMOVE,
  METHOD_PROJECT_ARCHIVE,
  METHOD_PROJECT_ENABLE,
  METHOD_PROJECT_STOP,
  METHOD_AGENT_RENAME,
  METHOD_AGENT_DELETE,
  METHOD_AGENT_SELECT_SESSION_MODEL,
  METHOD_WORKSPACE_SELECT,
  METHOD_WORKSPACE_RECONNECT,
  METHOD_ADMISSION_DECIDE,
  METHOD_MACHINE_RESOLVE_CONFLICTS,
  METHOD_LEDGER_AUDIT,
  METHOD_LEDGER_COMPARE,
  METHOD_SESSION_RETRY_SYNC,
  METHOD_SESSION_EDIT_AND_RESEND,
  METHOD_SESSION_FORK,
  METHOD_SESSION_GOAL,
  METHOD_PROPOSAL_DECIDE,
  METHOD_SESSION_MARK_READ,
  METHOD_SESSION_MARK_UNREAD,
  METHOD_SESSION_ACKNOWLEDGE_FAILURE,
  METHOD_SESSION_SUGGEST_TITLE,
  METHOD_SESSION_SET_TAB_CLOSED,
  METHOD_SESSION_SET_COLLABORATION_STOPPED,
  METHOD_SESSION_SET_PARENT,
  METHOD_SESSION_SET_STATUS,
  METHOD_SESSION_UNDO_STATUS,
  METHOD_SESSION_TERMINATE,
  METHOD_DOC_OPEN,
  METHOD_DOC_READ,
  METHOD_DOC_EDIT,
  METHOD_DOC_CLOSE,
  METHOD_PLUGIN_INVOKE,
  METHOD_MACHINE_PING,
  METHOD_MACHINE_SAMPLE,
  METHOD_MACHINE_RESTART,
  METHOD_MACHINE_UPGRADE,
  METHOD_SURFACE_UPDATE,
  METHOD_SHARE_PUBLISH
])

const ACCOUNT_SCOPED_CANONICAL_METHODS = new Set<string>([
  METHOD_AUTH_START,
  METHOD_AUTH_CANCEL,
  METHOD_AUTH_RETRY,
  METHOD_AUTH_SIGN_OUT,
  METHOD_WORKSPACE_CREATE
])

// Matches Rust `router_dispatch.rs` (`action.starts_with("next")`) without
// duplicating per-action allowlists; rejects whitespace/case/punctuation tricks.
const NEXT_ACTION_PATTERN = /^next[A-Z][A-Za-z0-9]*$/

const REMOVED_NEXT_ACTIONS = new Set<string>([
  'nextAttach',
  'nextCall',
  'nextReady',
  'nextAck',
  'nextClose',
  'nextStop',
  'nextLookup'
])

// Explicit positive allowlist of zero-key desktop E2EE actions permitted for `UiClient`
// via `client/execute`. Must match `lody-app-protocol/contracts/ui-allowed-e2ee-actions.json`
// (`UI_CLIENT_ALLOWED_E2EE_ACTIONS`); unknown, key-custody, and key-exporting actions fail closed.
export const UI_CLIENT_ALLOWED_E2EE_ACTIONS: ReadonlySet<string> = new Set<string>([
  'desktop_abandon_recovery_replacement',
  'desktop_accept_dispatch_response',
  'desktop_accept_feature_rpc_response',
  'desktop_account_pairing_code',
  'desktop_account_pairing_request',
  'desktop_add_recovery_passkey',
  'desktop_admit_local_agent',
  'desktop_approve_account_pairing',
  'desktop_approve_member_join',
  'desktop_approve_remote_machine_pairing',
  'desktop_begin_recovery_replacement',
  'desktop_begin_remote_machine_pairing',
  'desktop_cancel_account_pairing',
  'desktop_cancel_pending_member_join',
  'desktop_cancel_remote_machine_pairing',
  'desktop_claim_member_join',
  'desktop_close',
  'desktop_content_streams_token',
  'desktop_continue_recovery_replacement',
  'desktop_create_member_invitation',
  'desktop_create_recovery_vault',
  'desktop_decline_account_pairing',
  'desktop_ingest_ledger_records',
  'desktop_inspect_account_pairing',
  'desktop_inspect_recovery_file',
  'desktop_inspect_remote_machine_pairing',
  'desktop_ledger_view',
  'desktop_list_recovery_passkeys',
  'desktop_management_state',
  'desktop_member_join_requests',
  'desktop_member_key_deliveries',
  'desktop_open',
  'desktop_open_content',
  'desktop_pending_member_join',
  'desktop_prepare_creation',
  'desktop_prepare_dispatch',
  'desktop_prepare_feature_rpc',
  'desktop_prepare_local_agent',
  'desktop_prepare_member_join',
  'desktop_private',
  'desktop_read_identity',
  'desktop_read_machine_sharing',
  'desktop_recent_account_security_events',
  'desktop_record_created',
  'desktop_recovery_passkey_available',
  'desktop_recovery_passkey_default_label',
  'desktop_recovery_replacement_plan',
  'desktop_refresh',
  'desktop_reject_member_join',
  'desktop_remove_member',
  'desktop_remove_recovery_passkey',
  'desktop_remove_recovery_password',
  'desktop_replace_recovery_vault',
  'desktop_request_account_pairing',
  'desktop_reset_identity',
  'desktop_reset_local_agent',
  'desktop_restore_from_recovery_file',
  'desktop_retry_member_key_delivery',
  'desktop_revoke_device',
  'desktop_revoke_device_and_rotate',
  'desktop_revoke_member_invitation',
  'desktop_save_recovery_vault_file',
  'desktop_seal',
  'desktop_set_member_role',
  'desktop_set_recovery_password',
  'desktop_setup_recovery_for_workspaces',
  'desktop_setup_workspace_recovery',
  'desktop_sign_fork_claim_resolution',
  'desktop_sign_permission_response',
  'desktop_sign_schedule_declaration',
  'desktop_status',
  'desktop_transfer_ownership',
  'desktop_update_keys',
  'desktop_update_machine_sharing',
  'desktop_upgrade_halt'
])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isValidU32Id(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 0xffff_ffff
}

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

export interface UiClientAuthContext {
  attachedScopes?: ReadonlyMap<number, string>
  activeWatches?: ReadonlyMap<number, string>
  pendingRpcIds?: ReadonlySet<string>
  messageKind?: 'request' | 'notification'
}

export interface UiClientNotificationAuthContext {
  attachedScopes?: ReadonlyMap<number, string>
  activeWatches?: ReadonlyMap<number, string>
}

function readOptionalStringField(
  obj: Record<string, unknown> | undefined,
  key: string,
  label: string
): { ok: true; value: string | undefined } | { ok: false; message: string } {
  if (!obj || !Object.hasOwn(obj, key) || obj[key] === undefined) {
    return { ok: true, value: undefined }
  }
  const value = obj[key]
  if (typeof value !== 'string') {
    return { ok: false, message: `${label} must be a string` }
  }
  return { ok: true, value }
}

function resolveCanonicalClientExecuteWorkspaceId(
  cmd: Record<string, unknown>
): { ok: true; workspaceId: string | undefined } | { ok: false; message: string } {
  const payloadObj = isPlainObject(cmd.payload) ? cmd.payload : undefined

  if (cmd.domain === 'extended' && cmd.namespace === 'desktopWorkspace') {
    const canonical = readOptionalStringField(
      payloadObj,
      'workspaceId',
      'desktopWorkspace payload.workspaceId'
    )
    if (!canonical.ok) return canonical
    const checks: Array<[Record<string, unknown> | undefined, string, string]> = [
      [cmd, 'workspace_id', 'desktopWorkspace command.workspace_id'],
      [cmd, 'workspaceId', 'desktopWorkspace command.workspaceId'],
      [payloadObj, 'workspace_id', 'desktopWorkspace payload.workspace_id']
    ]
    for (const [target, key, label] of checks) {
      const candidate = readOptionalStringField(target, key, label)
      if (!candidate.ok) return candidate
      if (candidate.value !== undefined && candidate.value !== canonical.value) {
        return {
          ok: false,
          message: `${label} conflicts with canonical desktopWorkspace payload.workspaceId`
        }
      }
    }
    return { ok: true, workspaceId: canonical.value }
  }

  // `domain === 'e2ee'`: Rust reads `cmd.workspace_id`.
  const canonical = readOptionalStringField(cmd, 'workspace_id', 'e2ee command.workspace_id')
  if (!canonical.ok) return canonical
  const checks: Array<[Record<string, unknown> | undefined, string, string]> = [
    [cmd, 'workspaceId', 'e2ee command.workspaceId'],
    [payloadObj, 'workspaceId', 'e2ee payload.workspaceId'],
    [payloadObj, 'workspace_id', 'e2ee payload.workspace_id']
  ]
  for (const [target, key, label] of checks) {
    const candidate = readOptionalStringField(target, key, label)
    if (!candidate.ok) return candidate
    if (candidate.value !== undefined && candidate.value !== canonical.value) {
      // Rust filters pairing candidates by payload.workspaceId. Window authorization
      // still uses the account route, even for a single requested workspace.
      if (
        cmd.action === 'desktop_request_account_pairing' &&
        canonical.value === '__account__' &&
        target === payloadObj &&
        key === 'workspaceId' &&
        candidate.value.trim().length > 0
      ) {
        continue
      }
      return {
        ok: false,
        message: `${label} conflicts with canonical e2ee command.workspace_id`
      }
    }
  }
  return { ok: true, workspaceId: canonical.value }
}

export function isWorkspaceAuthorizedForScope(
  scope: AppServerWindowScope,
  workspaceId: string | undefined
): boolean {
  if (scope.workspaceIds.includes('*')) return true
  if (scope.workspaceIds.includes(LOCAL_WORKSPACES_SCOPE) && workspaceId?.startsWith('lw_'))
    return true
  if (scope.workspaceIds.length === 0) return false
  if (workspaceId === undefined) return true
  return scope.workspaceIds.includes(workspaceId)
}

export function authorizeUiClientRpc(
  method: string,
  params: unknown,
  scope: AppServerWindowScope,
  isNextBuild: boolean = nextBuild,
  isNextCloudBuild: boolean = nextCloudBuild,
  context?: UiClientAuthContext
): { ok: true; workspaceId?: string; docId?: string } | { ok: false; message: string } {
  const normalized = method.trim()
  const messageKind = context?.messageKind ?? 'request'
  if (messageKind === 'notification' && CANONICAL_UI_CLIENT_NOTIFICATIONS.has(normalized)) {
    if (normalized === METHOD_VIEW_ACK) {
      if (!isPlainObject(params) || !isValidU32Id(params.watchId)) {
        return { ok: false, message: 'view/ack requires a valid u32 watchId' }
      }
      const watchWs = context?.activeWatches?.get(params.watchId)
      if (!watchWs) {
        return { ok: false, message: `Unknown or inactive watchId '${params.watchId}'` }
      }
      if (!isWorkspaceAuthorizedForScope(scope, watchWs)) {
        return { ok: false, message: `Window scope forbids workspace '${watchWs}'` }
      }
      return { ok: true, workspaceId: watchWs }
    }
  }

  const allowedMethods = isNextBuild ? NEXT_ALLOWED_UI_METHODS : LEGACY_ALLOWED_UI_METHODS
  if (!allowedMethods.has(normalized)) {
    return { ok: false, message: `UiClient is forbidden from invoking '${normalized}'` }
  }

  let workspaceId: string | undefined
  let allowEmptyWorkspaceScope = false

  if (normalized === METHOD_WORKSPACE_ATTACH) {
    if (params !== undefined && !isPlainObject(params)) {
      return { ok: false, message: 'workspace/attach requires an object or omitted params' }
    }
    if (
      isPlainObject(params) &&
      Object.hasOwn(params, 'workspaceId') &&
      params.workspaceId !== undefined
    ) {
      const ws = readNonEmptyString(params.workspaceId)
      if (!ws) {
        return { ok: false, message: 'workspace/attach workspaceId must be a non-empty string' }
      }
      workspaceId = ws
    } else if (
      scope.workspaceIds.includes(LOCAL_WORKSPACES_SCOPE) ||
      scope.workspaceIds.some((id) => id.startsWith('lw_'))
    ) {
      allowEmptyWorkspaceScope = true
    } else {
      return { ok: false, message: 'workspace/attach requires workspaceId outside local scope' }
    }
  } else if (normalized === METHOD_WORKSPACE_DETACH) {
    if (!isPlainObject(params) || !isValidU32Id(params.scopeId)) {
      return { ok: false, message: 'workspace/detach requires a valid u32 scopeId' }
    }
    const scopeWs = context?.attachedScopes?.get(params.scopeId)
    if (!scopeWs) {
      return { ok: false, message: `Unknown or unattached scopeId '${params.scopeId}'` }
    }
    workspaceId = scopeWs
  } else if (normalized === METHOD_VIEW_READ) {
    if (!isPlainObject(params)) {
      return { ok: false, message: 'view/read requires a params object' }
    }
    if (isPlainObject(params.query)) {
      const queryWs = readNonEmptyString(params.query.workspaceId)
      const targetWs = isPlainObject(params.query.target)
        ? readNonEmptyString(params.query.target.workspaceId)
        : undefined
      const ws = queryWs ?? targetWs
      if (!ws) {
        return { ok: false, message: 'view/read query requires a non-empty workspaceId' }
      }
      workspaceId = ws
    } else if (params.query === undefined && isValidU32Id(params.watchId)) {
      const watchWs = context?.activeWatches?.get(params.watchId)
      if (!watchWs) {
        return { ok: false, message: `Unknown or inactive watchId '${params.watchId}'` }
      }
      workspaceId = watchWs
    } else {
      return { ok: false, message: 'view/read requires a valid query or active watchId' }
    }
  } else if (normalized === METHOD_VIEW_WATCH) {
    if (!isPlainObject(params) || !isPlainObject(params.query)) {
      return { ok: false, message: 'view/watch requires a query object' }
    }
    const ws = readNonEmptyString(params.query.workspaceId)
    if (!ws) {
      return { ok: false, message: 'view/watch query requires a non-empty workspaceId' }
    }
    if (Object.hasOwn(params, 'replace') && params.replace !== undefined) {
      if (!isValidU32Id(params.replace)) {
        return { ok: false, message: 'view/watch replace must be a valid u32 watchId' }
      }
      const replacedWs = context?.activeWatches?.get(params.replace)
      if (!replacedWs || replacedWs !== ws) {
        return {
          ok: false,
          message: `view/watch replace watchId '${params.replace}' is not active for workspace '${ws}'`
        }
      }
    }
    workspaceId = ws
  } else if (normalized === METHOD_WATCH_CLOSE) {
    if (!isPlainObject(params) || !isValidU32Id(params.watchId)) {
      return { ok: false, message: 'watch/close requires a valid u32 watchId' }
    }
    const watchWs = context?.activeWatches?.get(params.watchId)
    if (!watchWs) {
      return { ok: false, message: `Unknown or inactive watchId '${params.watchId}'` }
    }
    workspaceId = watchWs
  } else if (normalized === METHOD_CALL_CANCEL) {
    if (!isPlainObject(params) || !isValidU32Id(params.id)) {
      return { ok: false, message: 'call/cancel requires a valid u32 id' }
    }
    if (!context?.pendingRpcIds?.has(String(params.id))) {
      return { ok: false, message: `call/cancel target id '${params.id}' is not in flight` }
    }
    allowEmptyWorkspaceScope = true
  } else if (
    normalized === METHOD_INPUT_SUBMIT ||
    normalized === METHOD_INPUT_RETRY ||
    normalized === METHOD_INPUT_ABANDON ||
    normalized === METHOD_QUEUE_MOVE ||
    normalized === METHOD_QUEUE_EDIT ||
    normalized === METHOD_QUEUE_PROMOTE ||
    normalized === METHOD_QUEUE_WITHDRAW ||
    normalized === METHOD_INTERACTION_RESPOND ||
    normalized === METHOD_DRAFT_SAVE ||
    normalized === METHOD_DRAFT_CLEAR ||
    normalized === METHOD_TURN_STOP
  ) {
    if (!isPlainObject(params) || !isPlainObject(params.target)) {
      return { ok: false, message: `${normalized} requires a target object` }
    }
    const ws = readNonEmptyString(params.target.workspaceId)
    if (!ws) {
      return { ok: false, message: `${normalized} requires a non-empty target.workspaceId` }
    }
    workspaceId = ws
  } else if (normalized === METHOD_ATTACHMENT_STAGE || normalized === METHOD_ATTACHMENT_CANCEL) {
    if (!isPlainObject(params)) {
      return { ok: false, message: `${normalized} requires a params object` }
    }
    const ws = readNonEmptyString(params.workspaceId)
    if (!ws) {
      return { ok: false, message: `${normalized} requires a non-empty workspaceId` }
    }
    if (!context?.attachedScopes || ![...context.attachedScopes.values()].includes(ws)) {
      return {
        ok: false,
        message: `${normalized} requires an attached scope for workspace '${ws}'`
      }
    }
    workspaceId = ws
  } else if (ACCOUNT_SCOPED_CANONICAL_METHODS.has(normalized)) {
    if (!isPlainObject(params)) {
      return { ok: false, message: `${normalized} requires a params object` }
    }
    allowEmptyWorkspaceScope = true
  } else if (normalized === METHOD_PAIRING_START) {
    if (!isPlainObject(params)) {
      return { ok: false, message: 'pairing/start requires a params object' }
    }
    if (Object.hasOwn(params, 'workspaceId') && params.workspaceId !== undefined) {
      const ws = readNonEmptyString(params.workspaceId)
      if (!ws) {
        return { ok: false, message: 'pairing/start workspaceId must be a non-empty string' }
      }
      workspaceId = ws
    } else {
      allowEmptyWorkspaceScope = true
    }
  } else if (WORKSPACE_SCOPED_CANONICAL_METHODS.has(normalized)) {
    if (!isPlainObject(params)) {
      return { ok: false, message: `${normalized} requires a params object` }
    }
    const ws = readNonEmptyString(params.workspaceId)
    if (!ws) {
      return { ok: false, message: `${normalized} requires a non-empty workspaceId` }
    }
    workspaceId = ws
  } else if (normalized === METHOD_CLIENT_EXECUTE) {
    if (!isPlainObject(params) || !isPlainObject(params.command)) {
      return { ok: false, message: 'client/execute requires a command object' }
    }
    const cmd = params.command
    if (typeof cmd.domain !== 'string' || typeof cmd.action !== 'string') {
      return { ok: false, message: 'client/execute command requires domain and action' }
    }
    const actionLower = cmd.action.trim().toLowerCase()
    if (isNextBuild) {
      if (cmd.domain !== 'extended' || cmd.namespace !== 'desktopWorkspace') {
        return {
          ok: false,
          message: `Next UiClient is forbidden from client/execute domain '${cmd.domain}'`
        }
      }
      if (isNextCloudBuild) {
        if (cmd.action !== 'nextCloud') {
          return {
            ok: false,
            message: `Next cloud UiClient is forbidden from action '${cmd.action}'`
          }
        }
      } else {
        if (cmd.action === 'nextCloud') {
          return {
            ok: false,
            message: 'Local Next UiClient is forbidden from invoking nextCloud'
          }
        }
        if (REMOVED_NEXT_ACTIONS.has(cmd.action)) {
          return {
            ok: false,
            message: `Next UiClient action '${cmd.action}' is removed; use canonical top-level RPC`
          }
        }
        if (!NEXT_ACTION_PATTERN.test(cmd.action)) {
          return {
            ok: false,
            message: `Next UiClient is forbidden from non-next desktopWorkspace action '${cmd.action}'`
          }
        }
      }
    } else if (cmd.domain === 'e2ee') {
      if (!UI_CLIENT_ALLOWED_E2EE_ACTIONS.has(actionLower)) {
        return {
          ok: false,
          message: `UiClient is zero-key and forbidden from E2EE action '${cmd.action}'`
        }
      }
    } else if (cmd.domain === 'extended') {
      if (cmd.namespace !== 'desktopWorkspace') {
        return { ok: false, message: 'UiClient is forbidden from non-desktop extended namespace' }
      }
    } else {
      return {
        ok: false,
        message: `UiClient is forbidden from client/execute domain '${cmd.domain}'`
      }
    }
    const resolvedWorkspace = resolveCanonicalClientExecuteWorkspaceId(cmd)
    if (!resolvedWorkspace.ok) {
      return { ok: false, message: resolvedWorkspace.message }
    }
    if (isNextBuild && isNextCloudBuild) {
      const payloadObj = isPlainObject(cmd.payload) ? cmd.payload : undefined
      const op = payloadObj?.op
      if (!payloadObj || typeof op !== 'string') {
        return { ok: false, message: 'nextCloud requires a payload object with op' }
      }
      const ws = resolvedWorkspace.workspaceId
      if (NEXT_CLOUD_NO_WORKSPACE_OPS.has(op)) {
        if (ws !== undefined) {
          return { ok: false, message: `nextCloud op '${op}' does not accept workspaceId` }
        }
        allowEmptyWorkspaceScope = true
      } else if (NEXT_CLOUD_REQUIRED_WORKSPACE_OPS.has(op)) {
        if (!ws || ws.trim().length === 0) {
          return { ok: false, message: `nextCloud op '${op}' requires payload.workspaceId` }
        }
      } else if (NEXT_CLOUD_OPTIONAL_WORKSPACE_OPS.has(op)) {
        if (ws === undefined) {
          allowEmptyWorkspaceScope = true
        } else if (ws.trim().length === 0) {
          return { ok: false, message: 'nextCloud status workspaceId must be non-empty' }
        }
      } else {
        return { ok: false, message: `nextCloud op '${op}' is not allowed` }
      }
    } else if (
      isNextBuild &&
      (!resolvedWorkspace.workspaceId || resolvedWorkspace.workspaceId.trim().length === 0)
    ) {
      return {
        ok: false,
        message: `Next desktopWorkspace action '${cmd.action}' requires payload.workspaceId`
      }
    }
    workspaceId = resolvedWorkspace.workspaceId
  } else if (normalized === METHOD_LOCAL_PROJECT_READ) {
    if (!isPlainObject(params) || !isPlainObject(params.request)) {
      return { ok: false, message: 'local-project/read requires a request object' }
    }
    const reqType = params.request.type
    if (typeof reqType !== 'string' || !ALLOWED_READ_ONLY_PROJECT_CONTROL_TYPES.has(reqType)) {
      return {
        ok: false,
        message: `UiClient is forbidden from local-project control action '${String(reqType)}'`
      }
    }
    if (typeof params.request.workspaceId === 'string') {
      workspaceId = params.request.workspaceId
    }
  } else if (normalized === METHOD_TERMINAL_LIST || normalized === METHOD_TERMINAL_CLOSE_SESSION) {
    if (
      !isPlainObject(params) ||
      typeof params.sessionId !== 'string' ||
      params.sessionId.trim().length === 0
    ) {
      return { ok: false, message: `${normalized} requires a non-empty sessionId` }
    }
  } else if (normalized === METHOD_TERMINAL_OPEN) {
    if (
      !isPlainObject(params) ||
      typeof params.sessionId !== 'string' ||
      params.sessionId.trim().length === 0 ||
      typeof params.cols !== 'number' ||
      typeof params.rows !== 'number' ||
      params.cols <= 0 ||
      params.rows <= 0
    ) {
      return { ok: false, message: 'terminal/open requires sessionId, cols, and rows' }
    }
  } else if (normalized === METHOD_TERMINAL_ATTACH || normalized === METHOD_TERMINAL_RESIZE) {
    if (
      !isPlainObject(params) ||
      typeof params.terminalId !== 'string' ||
      params.terminalId.trim().length === 0 ||
      typeof params.cols !== 'number' ||
      typeof params.rows !== 'number' ||
      params.cols <= 0 ||
      params.rows <= 0
    ) {
      return { ok: false, message: `${normalized} requires terminalId, cols, and rows` }
    }
  } else if (normalized === METHOD_TERMINAL_INPUT) {
    if (
      !isPlainObject(params) ||
      typeof params.terminalId !== 'string' ||
      params.terminalId.trim().length === 0 ||
      typeof params.data !== 'string'
    ) {
      return { ok: false, message: 'terminal/input requires terminalId and data' }
    }
  } else if (normalized === METHOD_TERMINAL_CLOSE) {
    if (
      !isPlainObject(params) ||
      typeof params.terminalId !== 'string' ||
      params.terminalId.trim().length === 0
    ) {
      return { ok: false, message: 'terminal/close requires a non-empty terminalId' }
    }
  } else if (normalized === METHOD_LORO_SEND) {
    if (!isPlainObject(params) || typeof params.type !== 'string' || params.type.length === 0) {
      return { ok: false, message: 'loro/send requires a message object with type' }
    }
    if (typeof params.workspaceId === 'string') {
      workspaceId = params.workspaceId
    }
  }

  if (!allowEmptyWorkspaceScope && !isWorkspaceAuthorizedForScope(scope, workspaceId)) {
    return { ok: false, message: `Window scope forbids workspace '${workspaceId ?? '*'}'` }
  }

  return { ok: true, workspaceId }
}

export function authorizeUiClientNotification(
  method: string,
  params: unknown,
  scope: AppServerWindowScope,
  isNextBuild: boolean = nextBuild,
  isNextCloudBuild: boolean = nextCloudBuild,
  context?: UiClientNotificationAuthContext
): boolean {
  if (method === METHOD_VIEW_CHANGED) {
    if (!isPlainObject(params) || !isValidU32Id(params.watchId)) {
      return false
    }
    const watchWs = context?.activeWatches?.get(params.watchId)
    if (!watchWs) return false
    return isWorkspaceAuthorizedForScope(scope, watchWs)
  }
  if (method === METHOD_SCOPE_INVALIDATED) {
    if (!isPlainObject(params) || !isValidU32Id(params.scopeId)) {
      return false
    }
    // Always deliver clear-data revocation for a scope this window attached,
    // even if `scope.workspaceIds` has already been narrowed or emptied.
    return context?.attachedScopes?.has(params.scopeId) === true
  }
  if (isNextBuild) {
    if (isNextCloudBuild) return false
    if (method !== METHOD_DESKTOP_WORKSPACE_EVENT) return false
    if (!isPlainObject(params) || params.channel !== 'next' || !isPlainObject(params.payload)) {
      return false
    }
    const wsId =
      typeof params.payload.workspaceId === 'string' && params.payload.workspaceId.trim().length > 0
        ? params.payload.workspaceId
        : undefined
    if (!wsId) return false
    return isWorkspaceAuthorizedForScope(scope, wsId)
  }
  const wsId =
    isPlainObject(params) && typeof params.workspaceId === 'string' ? params.workspaceId : undefined
  return isWorkspaceAuthorizedForScope(scope, wsId)
}

interface BridgeConfig {
  ipcPath: string
  uiToken: string
  clientInstanceId?: string
  daemonRunFilePath?: string
  fallbackTerminalSocketPath?: string
}

function httpJsonOverUds(options: {
  socketPath: string
  method: 'GET' | 'POST'
  path: string
  headers: Record<string, string>
  body?: string
  timeoutMs: number
}): Promise<{ status: number; payload: unknown }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath: options.socketPath,
        method: options.method,
        path: options.path,
        headers: options.headers
      },
      (res) => {
        const chunks: Buffer[] = []
        let total = 0
        res.on('data', (chunk: Buffer) => {
          total += chunk.byteLength
          if (total > LOCAL_IPC_MAX_BODY_BYTES) {
            req.destroy(new Error('local_ipc_response_too_large'))
            return
          }
          chunks.push(chunk)
        })
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let payload: unknown = null
          try {
            payload = text ? JSON.parse(text) : null
          } catch {
            reject(new Error(`invalid_json_response:${res.statusCode ?? 0}`))
            return
          }
          resolve({ status: res.statusCode ?? 0, payload })
        })
        res.on('error', reject)
      }
    )
    req.setTimeout(options.timeoutMs, () => {
      req.destroy(new Error(`local_ipc_timeout:${options.timeoutMs}ms`))
    })
    req.on('error', reject)
    if (options.body !== undefined) {
      req.write(options.body)
    }
    req.end()
  })
}

interface PendingBridgeRpc {
  originalId: RequestId
  method: string
  accountEpoch: number
  workspaceEpoch: number
  workspaceId?: string
  scopeId?: number
  watchId?: number
  replaceWatchId?: number
}

interface PendingTerminalRpc {
  originalId: RequestId
  method: typeof METHOD_TERMINAL_LIST | typeof METHOD_TERMINAL_OPEN
  timeout: ReturnType<typeof setTimeout>
  accountEpoch: number
  workspaceEpoch: number
}

interface WindowBridgeContext {
  createSocket: (ipcPath: string) => BridgeSocket
  createTerminalSocket: (ipcPath: string) => BridgeSocket
  createDataPlaneSocket: (ipcPath: string) => BridgeSocket
  resolveTerminalSocketPath: () => string | null
  resolveDataPlaneEndpoint: () => { socketPath: string; token: string } | null
  isLocalAgentEnabled: () => boolean
  isNextBuild: boolean
  isNextCloudBuild: boolean
  executeLocalProjectRead: (request: Record<string, unknown>) => Promise<unknown>
  getAccountEpoch: () => number
  getWorkspaceEpoch: () => number
  isShuttingDown: () => boolean
  maxWindowQueueBytes: number
  maxWindowQueueMessages: number
  onWindowReady: (
    windowId: number,
    portLeaseId: string,
    connectionEpoch: number,
    assignedConnectionId: string
  ) => void
  onWindowDisconnected: (windowId: number, portLeaseId: string, reason: string) => void
  onServerShutdown: (reason: string) => void
  onFatal: (code: string, message: string) => void
}

class WindowBridgeConnection {
  readonly windowId: number
  readonly portLeaseId: string
  readonly port: BridgeMessagePort
  scope: AppServerWindowScope
  closed = false

  private readonly ctx: WindowBridgeContext
  private readonly outboundCredit: CreditChannel<
    Exclude<AppServerPortServerMessage, { type: 'credit' }>
  >
  private readonly inboundCredit: CreditChannel<never>
  private readonly pendingRpcs = new Map<string, PendingBridgeRpc>()
  private readonly pendingTerminalRpcs = new Map<string, PendingTerminalRpc>()
  private readonly pendingLocalProjectReads = new Set<{
    accountEpoch: number
    workspaceEpoch: number
  }>()
  private readonly accessedWorkspaceIds = new Set<string>()
  private readonly attachedScopes = new Map<number, string>()
  private readonly activeWatches = new Map<number, string>()
  private readonly watchScopes = new Map<number, number>()
  private readonly attachedTerminalIds = new Set<string>()
  private readonly terminalChannel: LocalTerminalChannel<Uint8Array>
  private readonly dataPlaneChannel: LocalDataPlaneChannel<Uint8Array>

  private socket: BridgeSocket | null = null
  private terminalReqSeq = 0
  private dataPlaneSubscribed = false
  private decoder = new WireFrameStreamDecoder()
  private reassembler = new WireFrameReassembler()
  private seqAck = new WireSeqAckWindow()
  private nextRpcSeq = 1
  private handshakePhase: 'idle' | 'awaiting-initialize' | 'ready' = 'idle'
  private initializeRpcId: string | null = null
  private connectionEpoch = 0
  private waitingForSocketDrain = false
  private socketDrainArmed = false
  private inboundAckScheduled = false

  constructor(
    windowId: number,
    portLeaseId: string,
    port: BridgeMessagePort,
    scope: AppServerWindowScope,
    ctx: WindowBridgeContext
  ) {
    this.windowId = windowId
    this.portLeaseId = portLeaseId
    this.port = port
    this.scope = {
      ...scope,
      workspaceIds: [...scope.workspaceIds]
    }
    this.ctx = ctx
    this.outboundCredit = new CreditChannel<
      Exclude<AppServerPortServerMessage, { type: 'credit' }>
    >({
      connectionEpoch: 0,
      maxQueueBytes: ctx.maxWindowQueueBytes,
      maxQueueMessages: ctx.maxWindowQueueMessages
    })
    this.inboundCredit = new CreditChannel<never>({
      connectionEpoch: 0,
      maxQueueBytes: ctx.maxWindowQueueBytes,
      maxQueueMessages: ctx.maxWindowQueueMessages
    })
    this.terminalChannel = new LocalTerminalChannel({
      resolveSocketPath: () => this.ctx.resolveTerminalSocketPath(),
      createSocket: (ipcPath) => this.ctx.createTerminalSocket(ipcPath),
      encodeWrite: encodeWireText,
      canConnect: () => !this.closed && !this.ctx.isShuttingDown(),
      onEvent: (event) => this.handleTerminalEvent(event),
      onProtocolError: () => {
        this.attachedTerminalIds.clear()
        this.rejectPendingTerminalRpcs('invalid_terminal_server_event')
      },
      onSocketError: (err, reason) => {
        this.rejectPendingTerminalRpcs(reason)
        if (!this.closed) {
          this.postToWindowWithBackpressure({
            type: 'rpc-notification',
            method: METHOD_TERMINAL_EVENT,
            params: { type: 'error', code: 'daemon_unavailable', message: err.message }
          })
        }
      },
      onSocketClose: (reason) => {
        this.rejectPendingTerminalRpcs(reason)
      }
    })
    this.dataPlaneChannel = new LocalDataPlaneChannel({
      resolveEndpoint: () => this.ctx.resolveDataPlaneEndpoint(),
      createSocket: (ipcPath) => this.ctx.createDataPlaneSocket(ipcPath),
      encodeWrite: encodeWireText,
      hasActiveConsumers: () => this.dataPlaneSubscribed,
      canConnect: () => !this.closed && !this.ctx.isShuttingDown(),
      onConnectionChange: (connected) => {
        if (!this.closed && this.dataPlaneSubscribed) {
          this.postToWindowWithBackpressure({
            type: 'rpc-notification',
            method: METHOD_LORO_STATUS,
            params: connected
          })
        }
      },
      onMessage: (message) => {
        const currentAccountEpoch = this.ctx.getAccountEpoch()
        const currentWorkspaceEpoch = this.ctx.getWorkspaceEpoch()
        if (
          this.scope.accountEpoch !== currentAccountEpoch ||
          this.scope.workspaceEpoch !== currentWorkspaceEpoch
        ) {
          return
        }
        const wsId = 'workspaceId' in message ? message.workspaceId : undefined
        if (!isWorkspaceAuthorizedForScope(this.scope, wsId)) return
        this.postToWindowWithBackpressure({
          type: 'rpc-notification',
          method: METHOD_LORO_EVENT,
          params: message
        })
        if (this.outboundCredit.available <= 0) {
          this.dataPlaneChannel.pause()
        }
      }
    })
    this.dataPlaneChannel.setEnabled(ctx.isLocalAgentEnabled())
  }

  get isDisconnected(): boolean {
    return !this.closed && this.socket === null && this.handshakePhase === 'idle'
  }

  hasAccessedWorkspace(workspaceId: string): boolean {
    if (this.accessedWorkspaceIds.has(workspaceId)) return true
    for (const wsId of this.attachedScopes.values()) {
      if (wsId === workspaceId) return true
    }
    for (const wsId of this.activeWatches.values()) {
      if (wsId === workspaceId) return true
    }
    return false
  }

  private evictScope(scopeId: number): string | undefined {
    const workspaceId = this.attachedScopes.get(scopeId)
    this.attachedScopes.delete(scopeId)
    for (const [watchId, watchWsId] of [...this.activeWatches.entries()]) {
      const boundScope = this.watchScopes.get(watchId)
      if (
        boundScope === scopeId ||
        (boundScope === undefined && workspaceId !== undefined && watchWsId === workspaceId)
      ) {
        this.activeWatches.delete(watchId)
        this.watchScopes.delete(watchId)
      }
    }
    return workspaceId
  }

  private clearScopesAndWatches(): number[] {
    const scopeIds = [...this.attachedScopes.keys()]
    this.attachedScopes.clear()
    this.activeWatches.clear()
    this.watchScopes.clear()
    return scopeIds
  }

  private postControlToWindow(
    message: Extract<AppServerPortServerMessage, { type: 'rpc-notification' }>
  ): boolean {
    if (this.closed) return false
    try {
      this.port.postMessage({
        ...message,
        control: true
      })
      return true
    } catch {
      this.handleSocketDrop(
        'control_delivery_failed',
        `Failed to deliver control notification '${message.method}'`
      )
      return false
    }
  }

  private recordAccessedWorkspace(workspaceId: string | undefined): void {
    if (typeof workspaceId === 'string' && workspaceId.trim().length > 0) {
      this.accessedWorkspaceIds.add(workspaceId.trim())
    }
  }

  connect(cfg: BridgeConfig): void {
    if (this.closed || this.ctx.isShuttingDown()) return
    if (this.socket) {
      const old = this.socket
      this.socket = null
      old.destroy()
    }
    this.decoder = new WireFrameStreamDecoder()
    this.reassembler = new WireFrameReassembler()
    this.seqAck = new WireSeqAckWindow()
    this.handshakePhase = 'awaiting-initialize'
    this.initializeRpcId = null
    this.waitingForSocketDrain = false
    this.socketDrainArmed = false

    const conn = this.ctx.createSocket(cfg.ipcPath)
    this.socket = conn

    conn.on('data', (chunk) => {
      if (this.closed || this.ctx.isShuttingDown() || this.socket !== conn) return
      try {
        const frames = this.decoder.pushChunk(chunk)
        for (const frame of frames) {
          this.handleServerMessage(frame)
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        this.ctx.onFatal('protocol_mismatch', message)
        conn.destroy()
      }
    })

    conn.on('error', (err: NodeJS.ErrnoException) => {
      if (this.closed || this.ctx.isShuttingDown() || this.socket !== conn) return
      if (err.code === 'ENOSPC' || err.code === 'EMFILE') {
        this.ctx.onFatal(err.code, err.message)
        return
      }
      this.handleSocketDrop('socket_error', err.message)
    })

    conn.on('close', () => {
      if (this.closed || this.ctx.isShuttingDown() || this.socket !== conn) return
      this.handleSocketDrop('socket_closed', 'Bridge socket closed')
    })

    conn.once('connect', () => {
      if (this.closed || this.ctx.isShuttingDown() || this.socket !== conn) return
      const reqId = `init:${this.nextRpcSeq++}`
      this.initializeRpcId = reqId
      const initReq: JsonRpcRequest<InitializeParams> = {
        jsonrpc: JSONRPC_VERSION,
        id: reqId,
        method: METHOD_INITIALIZE,
        params: {
          protocolVersion: APP_PROTOCOL_VERSION,
          role: 'ui_client',
          token: cfg.uiToken,
          clientInstanceId: `${cfg.clientInstanceId ?? 'bridge'}-w${this.windowId}-${this.portLeaseId}`,
          capabilities: ['wire_v1']
        }
      }
      this.sendJsonRpcWire(initReq)
    })
  }

  private allocateSeq(): number {
    return this.seqAck.allocateSeqId()
  }

  private allocateStreamId(): number {
    return this.seqAck.allocateStreamId()
  }

  private scheduleInboundAckFlush(): void {
    if (this.closed || this.inboundAckScheduled || this.waitingForSocketDrain) return
    this.inboundAckScheduled = true
    queueMicrotask(() => {
      this.inboundAckScheduled = false
      if (this.closed || this.waitingForSocketDrain || this.ctx.isShuttingDown()) return
      const ack = this.inboundCredit.flushPendingAck()
      if (ack) {
        try {
          this.port.postMessage({ type: 'credit', ...ack })
        } catch {}
      }
    })
  }

  private armSocketDrain(): void {
    const sock = this.socket
    if (!sock || this.socketDrainArmed || this.closed || this.ctx.isShuttingDown()) return
    this.socketDrainArmed = true
    sock.once('drain', () => {
      if (this.socket !== sock) return
      this.socketDrainArmed = false
      if (this.closed) return
      this.waitingForSocketDrain = false
      const granted = this.inboundCredit.flushPendingAck()
      if (granted !== null) {
        try {
          this.port.postMessage({ type: 'credit', ...granted })
        } catch {}
      }
    })
  }

  private writeWireFramesToSocket(
    frames: WireFrame[],
    trackDrain = false
  ): { wrote: boolean; allOk: boolean } {
    if (!this.socket || this.closed || this.ctx.isShuttingDown()) {
      return { wrote: false, allOk: false }
    }
    let allOk = true
    for (const frame of frames) {
      const encoded = encodeWireFrame(frame)
      if (!this.socket.write(encoded)) {
        allOk = false
      }
    }
    if (trackDrain && !allOk) {
      this.waitingForSocketDrain = true
      this.armSocketDrain()
    }
    return { wrote: true, allOk }
  }

  private sendJsonRpcWire(
    payloadObj: JsonRpcRequest | JsonRpcNotification,
    targetSocket?: BridgeSocket
  ): void {
    const sock = targetSocket ?? this.socket
    if (!sock) return
    const bytes = encodeWireText(JSON.stringify(payloadObj))
    const ackId = this.seqAck.lastReceivedSeqId
    const frames = splitIntoWireChunks({
      kind: 'rpc_json',
      streamId: bytes.byteLength > 64 * 1024 ? this.allocateStreamId() : 0,
      ackId,
      payload: bytes,
      nextSeq: () => this.allocateSeq()
    })
    for (const frame of frames) {
      sock.write(encodeWireFrame(frame))
    }
    this.seqAck.markAckSent(ackId)
  }

  private postToWindowWithBackpressure(
    message: Exclude<AppServerPortServerMessage, { type: 'credit' }>,
    byteCost?: number
  ): void {
    if (this.closed) return
    const rawCost =
      byteCost !== undefined && byteCost > 0 ? byteCost : measurePortMessageBytes(message)
    const outcome = this.outboundCredit.trySendOrEnqueue(message, rawCost)
    if (outcome.status === 'sent') {
      this.port.postMessage({
        ...message,
        creditBytes: outcome.chargeBytes,
        creditEpoch: outcome.connectionEpoch
      })
      return
    }
    if (outcome.status === 'overflow') {
      // What it missed cannot be replayed, so the window starts over on a new connection.
      this.handleSocketDrop('window_too_slow', 'Window fell too far behind')
    }
  }

  private handleSocketDrop(code: string, reason: string): void {
    const sock = this.socket
    if (!sock) return
    this.socket = null
    this.handshakePhase = 'idle'
    this.initializeRpcId = null
    this.waitingForSocketDrain = false
    this.socketDrainArmed = false
    try {
      sock.destroy()
    } catch {}

    const pendingList = [...this.pendingRpcs.values()]
    this.pendingRpcs.clear()
    this.clearScopesAndWatches()

    for (const pending of pendingList) {
      try {
        this.port.postMessage({
          type: 'rpc-response',
          id: pending.originalId,
          error: { code: WINDOW_CONNECTION_LOST, message: reason }
        })
      } catch {}
    }
    try {
      this.port.postMessage({ type: 'error', code, message: reason })
    } catch {}
    this.ctx.onWindowDisconnected(this.windowId, this.portLeaseId, reason)
  }

  private handleServerMessage(raw: WireFrame): void {
    this.seqAck.recordIncoming(raw.seqId, raw.ackId)
    if (raw.kind === 'ping') {
      const ackId = this.seqAck.lastReceivedSeqId
      const res = this.writeWireFramesToSocket([createControlWireFrame('pong', ackId)])
      if (res.wrote) {
        this.seqAck.markAckSent(ackId)
      }
      return
    }
    if (raw.kind === 'close') {
      this.ctx.onServerShutdown(raw.header?.closeReason ?? 'server_closed')
      return
    }
    if (raw.kind === 'ack' || raw.kind === 'pong') {
      return
    }
    if (this.handshakePhase === 'ready' && this.seqAck.shouldSendAck()) {
      const ackId = this.seqAck.lastReceivedSeqId
      const res = this.writeWireFramesToSocket([createControlWireFrame('ack', ackId)])
      if (res.wrote) {
        this.seqAck.markAckSent(ackId)
      }
    }

    const assembled = this.reassembler.push(raw)
    if (!assembled) return

    const currentAccountEpoch = this.ctx.getAccountEpoch()
    const currentWorkspaceEpoch = this.ctx.getWorkspaceEpoch()

    if (assembled.kind === 'rpc_json') {
      let parsed: unknown
      try {
        parsed = JSON.parse(decodeWireText(assembled.payload))
      } catch {
        return
      }
      if (!isPlainObject(parsed)) return

      if (isValidRequestId(parsed.id) && ('result' in parsed || 'error' in parsed)) {
        const idStr = String(parsed.id)
        if (this.handshakePhase === 'awaiting-initialize' && idStr === this.initializeRpcId) {
          this.initializeRpcId = null
          if (parsed.error && isPlainObject(parsed.error)) {
            const errCode = Number(parsed.error.code)
            const msg =
              typeof parsed.error.message === 'string' ? parsed.error.message : 'Initialize failed'
            this.ctx.onFatal(errCode === -32006 ? 'unauthorized' : 'protocol_mismatch', msg)
            return
          }
          const result = parsed.result as InitializeResult | undefined
          if (
            !result ||
            result.protocolVersion !== APP_PROTOCOL_VERSION ||
            result.role !== 'ui_client'
          ) {
            this.ctx.onFatal('protocol_mismatch', 'Incompatible lody-app-server handshake response')
            return
          }
          this.connectionEpoch = result.connectionEpoch
          this.outboundCredit.resetEpoch(this.connectionEpoch)
          this.inboundCredit.resetEpoch(this.connectionEpoch)
          const initializedNote: JsonRpcNotification<InitializedNotification> = {
            jsonrpc: JSONRPC_VERSION,
            method: METHOD_INITIALIZED,
            params: {
              protocolVersion: APP_PROTOCOL_VERSION,
              role: 'ui_client'
            }
          }
          this.sendJsonRpcWire(initializedNote)
          this.handshakePhase = 'ready'
          this.postToWindowWithBackpressure({
            type: 'ready',
            connectionEpoch: this.connectionEpoch,
            accountEpoch: currentAccountEpoch,
            workspaceEpoch: currentWorkspaceEpoch
          })
          this.ctx.onWindowReady(
            this.windowId,
            this.portLeaseId,
            this.connectionEpoch,
            result.assignedConnectionId
          )
          return
        }

        const pending = this.pendingRpcs.get(idStr)
        if (!pending) return
        this.pendingRpcs.delete(idStr)

        if (
          pending.accountEpoch !== currentAccountEpoch ||
          pending.workspaceEpoch !== currentWorkspaceEpoch ||
          this.scope.accountEpoch !== currentAccountEpoch ||
          this.scope.workspaceEpoch !== currentWorkspaceEpoch
        ) {
          if (pending.watchId !== undefined && parsed.error) {
            this.activeWatches.delete(pending.watchId)
            this.watchScopes.delete(pending.watchId)
          }
          return
        }

        if (pending.method === METHOD_WORKSPACE_ATTACH && parsed.error === undefined) {
          const resultObj = isPlainObject(parsed.result) ? parsed.result : undefined
          const scopeId = resultObj?.scopeId
          const resWorkspaceId = readNonEmptyString(resultObj?.workspaceId)
          if (
            !isValidU32Id(scopeId) ||
            !resWorkspaceId ||
            !isWorkspaceAuthorizedForScope(this.scope, resWorkspaceId) ||
            (pending.workspaceId === undefined && !resWorkspaceId.startsWith('lw_')) ||
            (pending.workspaceId !== undefined && pending.workspaceId !== resWorkspaceId)
          ) {
            this.postToWindowWithBackpressure({
              type: 'rpc-response',
              id: pending.originalId,
              error: {
                code: JSONRPC_ERROR_CODES.FORBIDDEN,
                message: 'workspace/attach returned invalid or unauthorized scope'
              }
            })
            return
          }
          this.attachedScopes.set(scopeId, resWorkspaceId)
          this.recordAccessedWorkspace(resWorkspaceId)
        } else if (
          pending.method === METHOD_WORKSPACE_DETACH &&
          parsed.error === undefined &&
          pending.scopeId !== undefined
        ) {
          this.evictScope(pending.scopeId)
        } else if (pending.method === METHOD_VIEW_WATCH && pending.watchId !== undefined) {
          if (parsed.error !== undefined) {
            this.activeWatches.delete(pending.watchId)
            this.watchScopes.delete(pending.watchId)
          } else {
            const resultObj = isPlainObject(parsed.result) ? parsed.result : undefined
            const resultScopeId = resultObj?.scopeId
            if (isValidU32Id(resultScopeId)) {
              const attachedWs = this.attachedScopes.get(resultScopeId)
              if (attachedWs !== undefined && attachedWs !== pending.workspaceId) {
                this.activeWatches.delete(pending.watchId)
                this.watchScopes.delete(pending.watchId)
                this.postToWindowWithBackpressure({
                  type: 'rpc-response',
                  id: pending.originalId,
                  error: {
                    code: JSONRPC_ERROR_CODES.FORBIDDEN,
                    message: 'view/watch returned scopeId bound to a different workspace'
                  }
                })
                return
              }
              if (this.activeWatches.has(pending.watchId)) {
                this.watchScopes.set(pending.watchId, resultScopeId)
              }
            }
            if (pending.replaceWatchId !== undefined) {
              this.activeWatches.delete(pending.replaceWatchId)
              this.watchScopes.delete(pending.replaceWatchId)
            }
          }
        }

        this.postToWindowWithBackpressure(
          {
            type: 'rpc-response',
            id: pending.originalId,
            ...(parsed.result !== undefined ? { result: parsed.result } : {}),
            ...(parsed.error !== undefined ? { error: parsed.error as JsonRpcError } : {})
          },
          assembled.payload.byteLength
        )
        return
      }

      if (typeof parsed.method === 'string' && parsed.method.length > 0) {
        if (
          this.scope.accountEpoch !== currentAccountEpoch ||
          this.scope.workspaceEpoch !== currentWorkspaceEpoch
        ) {
          return
        }
        if (
          !authorizeUiClientNotification(
            parsed.method,
            parsed.params,
            this.scope,
            this.ctx.isNextBuild,
            this.ctx.isNextCloudBuild,
            {
              attachedScopes: this.attachedScopes,
              activeWatches: this.activeWatches
            }
          )
        ) {
          return
        }
        if (parsed.method === METHOD_SCOPE_INVALIDATED && isPlainObject(parsed.params)) {
          const scopeId = parsed.params.scopeId
          if (isValidU32Id(scopeId)) {
            this.evictScope(scopeId)
          }
          this.postControlToWindow({
            type: 'rpc-notification',
            method: parsed.method,
            params: parsed.params
          })
          return
        }
        if (
          parsed.method === METHOD_VIEW_CHANGED &&
          isPlainObject(parsed.params) &&
          parsed.params.state === 'closed' &&
          isValidU32Id(parsed.params.watchId)
        ) {
          this.activeWatches.delete(parsed.params.watchId)
          this.watchScopes.delete(parsed.params.watchId)
        }
        this.postToWindowWithBackpressure(
          {
            type: 'rpc-notification',
            method: parsed.method,
            ...(parsed.params !== undefined ? { params: parsed.params } : {})
          },
          assembled.payload.byteLength
        )
      }
      return
    }
  }

  handleWindowMessage(rawData: unknown): void {
    if (this.closed || this.ctx.isShuttingDown()) return
    if (rawData === undefined || rawData === null) return
    if (rawData instanceof Uint8Array && rawData.byteLength === 0) return
    if (rawData instanceof ArrayBuffer && rawData.byteLength === 0) return

    const msg = parsePortClientMessage(rawData)
    if (!msg) {
      const rawCredit =
        isPlainObject(rawData) &&
        typeof rawData.creditBytes === 'number' &&
        Number.isInteger(rawData.creditBytes) &&
        rawData.creditBytes > 0
          ? rawData.creditBytes
          : 64
      try {
        this.postToWindowWithBackpressure({
          type: 'error',
          code: 'invalid_message',
          message: 'Rejected malformed Renderer bridge message'
        })
      } finally {
        if (!this.waitingForSocketDrain) {
          const ack = this.inboundCredit.recordConsumed(rawCredit, true)
          if (ack) {
            this.port.postMessage({ type: 'credit', ...ack })
          } else if (this.inboundCredit.hasPendingAck) {
            this.scheduleInboundAckFlush()
          }
        } else {
          this.inboundCredit.recordConsumed(rawCredit, false)
        }
      }
      return
    }

    if (msg.type === 'credit') {
      const drained = this.outboundCredit.applyAck(msg)
      for (const item of drained) {
        if (this.closed) break
        this.port.postMessage({
          ...item.item,
          creditBytes: item.chargeBytes,
          creditEpoch: item.connectionEpoch
        })
      }
      if (this.outboundCredit.available > 0) {
        this.terminalChannel.resume()
        this.dataPlaneChannel.resume()
      }
      return
    }

    const inboundCost = msg.creditBytes ?? measurePortMessageBytes(msg)
    const isControlBypass =
      msg.creditBytes === undefined &&
      (msg.type === 'rpc-request' || msg.type === 'rpc-notification') &&
      CANONICAL_UI_CONTROL_METHODS.has(msg.method.trim()) &&
      inboundCost <= MAX_CONTROL_MESSAGE_BYTES
    let wroteToSocket = false
    let writeOk = true

    try {
      const currentAccountEpoch = this.ctx.getAccountEpoch()
      const currentWorkspaceEpoch = this.ctx.getWorkspaceEpoch()

      if (
        this.scope.accountEpoch !== currentAccountEpoch ||
        this.scope.workspaceEpoch !== currentWorkspaceEpoch
      ) {
        if (msg.type === 'rpc-request') {
          this.postToWindowWithBackpressure({
            type: 'rpc-response',
            id: msg.id,
            error: { code: WINDOW_CONNECTION_LOST, message: 'Access fence invalidated' }
          })
        }
        return
      }

      if (
        msg.type === 'rpc-request' &&
        (msg.method === METHOD_TERMINAL_LIST ||
          msg.method === METHOD_TERMINAL_OPEN ||
          msg.method === METHOD_LOCAL_PROJECT_READ ||
          msg.method === METHOD_LORO_IS_CONNECTED)
      ) {
        const authz = authorizeUiClientRpc(
          msg.method,
          msg.params,
          this.scope,
          this.ctx.isNextBuild,
          this.ctx.isNextCloudBuild
        )
        if (!authz.ok) {
          this.postToWindowWithBackpressure({
            type: 'rpc-response',
            id: msg.id,
            error: { code: -32002, message: authz.message }
          })
          return
        }
        this.recordAccessedWorkspace(authz.workspaceId)
        if (msg.method === METHOD_LORO_IS_CONNECTED) {
          this.postToWindowWithBackpressure({
            type: 'rpc-response',
            id: msg.id,
            result: this.dataPlaneChannel.isConnected
          })
          return
        }
        if (msg.method === METHOD_LOCAL_PROJECT_READ) {
          const reqObj = (msg.params as { request: Record<string, unknown> }).request
          const readFence = {
            accountEpoch: currentAccountEpoch,
            workspaceEpoch: currentWorkspaceEpoch
          }
          this.pendingLocalProjectReads.add(readFence)
          void this.ctx
            .executeLocalProjectRead(reqObj)
            .then((result) => {
              if (
                this.closed ||
                this.ctx.getAccountEpoch() !== readFence.accountEpoch ||
                this.ctx.getWorkspaceEpoch() !== readFence.workspaceEpoch ||
                this.scope.accountEpoch !== readFence.accountEpoch ||
                this.scope.workspaceEpoch !== readFence.workspaceEpoch
              ) {
                return
              }
              this.postToWindowWithBackpressure({
                type: 'rpc-response',
                id: msg.id,
                result
              })
            })
            .catch((err) => {
              if (this.closed) return
              this.postToWindowWithBackpressure({
                type: 'rpc-response',
                id: msg.id,
                error: {
                  code: -32005,
                  message: err instanceof Error ? err.message : String(err)
                }
              })
            })
            .finally(() => {
              this.pendingLocalProjectReads.delete(readFence)
            })
          return
        }
        this.handleTerminalRequest(
          msg.id,
          msg.method,
          msg.params as Record<string, unknown>,
          currentAccountEpoch,
          currentWorkspaceEpoch
        )
        return
      }

      if (
        msg.type === 'rpc-notification' &&
        (msg.method === METHOD_TERMINAL_ATTACH ||
          msg.method === METHOD_TERMINAL_INPUT ||
          msg.method === METHOD_TERMINAL_RESIZE ||
          msg.method === METHOD_TERMINAL_CLOSE ||
          msg.method === METHOD_TERMINAL_CLOSE_SESSION)
      ) {
        const authz = authorizeUiClientRpc(
          msg.method,
          msg.params,
          this.scope,
          this.ctx.isNextBuild,
          this.ctx.isNextCloudBuild
        )
        if (!authz.ok) {
          this.postToWindowWithBackpressure({
            type: 'error',
            code: 'forbidden',
            message: authz.message
          })
          return
        }
        this.recordAccessedWorkspace(authz.workspaceId)
        this.handleTerminalNotification(msg.method, msg.params as Record<string, unknown>)
        return
      }

      if (
        msg.type === 'rpc-notification' &&
        (msg.method === METHOD_LORO_SUBSCRIBE || msg.method === METHOD_LORO_SEND)
      ) {
        const authz = authorizeUiClientRpc(
          msg.method,
          msg.params,
          this.scope,
          this.ctx.isNextBuild,
          this.ctx.isNextCloudBuild
        )
        if (!authz.ok) {
          this.postToWindowWithBackpressure({
            type: 'error',
            code: 'forbidden',
            message: authz.message
          })
          return
        }
        this.recordAccessedWorkspace(authz.workspaceId)
        if (msg.method === METHOD_LORO_SUBSCRIBE) {
          this.subscribeDataPlane()
        } else {
          this.sendDataPlaneMessage(msg.params as Record<string, unknown>)
        }
        return
      }

      if (this.handshakePhase !== 'ready' || !this.socket) {
        if (msg.type === 'rpc-request') {
          this.postToWindowWithBackpressure({
            type: 'rpc-response',
            id: msg.id,
            error: { code: WINDOW_CONNECTION_LOST, message: 'App server bridge is not connected' }
          })
        }
        return
      }

      if (msg.type === 'rpc-request') {
        const normalizedMethod = msg.method.trim()
        const isCanonical = CANONICAL_UI_REQUEST_METHODS.has(normalizedMethod)
        if (U32_ID_REQUIRED_METHODS.has(normalizedMethod) && !isValidU32Id(msg.id)) {
          this.postToWindowWithBackpressure({
            type: 'rpc-response',
            id: msg.id,
            error: {
              code: JSONRPC_ERROR_CODES.INVALID_REQUEST,
              message: `${normalizedMethod} requires a u32 integer request id in [1, 0xffffffff]`
            }
          })
          return
        }
        const authz = authorizeUiClientRpc(
          msg.method,
          msg.params,
          this.scope,
          this.ctx.isNextBuild,
          this.ctx.isNextCloudBuild,
          {
            attachedScopes: this.attachedScopes,
            activeWatches: this.activeWatches,
            pendingRpcIds: new Set(this.pendingRpcs.keys()),
            messageKind: 'request'
          }
        )
        if (!authz.ok) {
          this.postToWindowWithBackpressure({
            type: 'rpc-response',
            id: msg.id,
            error: { code: JSONRPC_ERROR_CODES.FORBIDDEN, message: authz.message }
          })
          return
        }
        this.recordAccessedWorkspace(authz.workspaceId)

        const wireId: RequestId =
          isCanonical || typeof msg.id === 'number'
            ? msg.id
            : `w${this.windowId}:${this.nextRpcSeq++}`
        const pendingKey = String(wireId)
        if (this.pendingRpcs.has(pendingKey)) {
          this.postToWindowWithBackpressure({
            type: 'rpc-response',
            id: msg.id,
            error: {
              code: JSONRPC_ERROR_CODES.INVALID_REQUEST,
              message: `Duplicate in-flight request id '${pendingKey}'`
            }
          })
          return
        }

        const req: JsonRpcRequest = {
          jsonrpc: JSONRPC_VERSION,
          id: wireId,
          method: msg.method,
          ...(msg.params !== undefined ? { params: msg.params } : {})
        }
        let reqJson: string
        try {
          reqJson = JSON.stringify(req)
        } catch {
          this.postToWindowWithBackpressure({
            type: 'rpc-response',
            id: msg.id,
            error: {
              code: JSONRPC_ERROR_CODES.INVALID_PARAMS,
              message: 'Invalid JSON-RPC request payload'
            }
          })
          return
        }

        const paramsObj = isPlainObject(msg.params) ? msg.params : undefined
        const pendingEntry: PendingBridgeRpc = {
          originalId: msg.id,
          method: normalizedMethod,
          accountEpoch: currentAccountEpoch,
          workspaceEpoch: currentWorkspaceEpoch,
          ...(authz.workspaceId !== undefined ? { workspaceId: authz.workspaceId } : {})
        }
        if (normalizedMethod === METHOD_WORKSPACE_DETACH && isValidU32Id(paramsObj?.scopeId)) {
          pendingEntry.scopeId = paramsObj.scopeId
        } else if (
          normalizedMethod === METHOD_VIEW_WATCH &&
          isValidU32Id(wireId) &&
          authz.workspaceId !== undefined
        ) {
          pendingEntry.watchId = wireId
          if (isValidU32Id(paramsObj?.replace)) {
            pendingEntry.replaceWatchId = paramsObj.replace
          }
          this.activeWatches.set(wireId, authz.workspaceId)
        }
        this.pendingRpcs.set(pendingKey, pendingEntry)

        const reqBytes = encodeWireText(reqJson)
        const ackId = this.seqAck.lastReceivedSeqId
        const isControl = CANONICAL_UI_CONTROL_METHODS.has(normalizedMethod)
        const frames = splitIntoWireChunks({
          kind: 'rpc_json',
          streamId: reqBytes.byteLength > 64 * 1024 ? this.allocateStreamId() : 0,
          ackId,
          ...(isControl ? { header: { priority: 'p0' as const } } : {}),
          payload: reqBytes,
          nextSeq: () => this.allocateSeq()
        })
        const res = this.writeWireFramesToSocket(frames, true)
        wroteToSocket = res.wrote
        writeOk = res.allOk
        if (res.wrote) {
          this.seqAck.markAckSent(ackId)
          if (normalizedMethod === METHOD_WATCH_CLOSE && isValidU32Id(paramsObj?.watchId)) {
            this.activeWatches.delete(paramsObj.watchId)
            this.watchScopes.delete(paramsObj.watchId)
          }
        } else {
          this.pendingRpcs.delete(pendingKey)
          if (pendingEntry.watchId !== undefined) {
            this.activeWatches.delete(pendingEntry.watchId)
            this.watchScopes.delete(pendingEntry.watchId)
          }
        }
        return
      }

      if (msg.type === 'rpc-notification') {
        const normalizedMethod = msg.method.trim()
        const authz = authorizeUiClientRpc(
          msg.method,
          msg.params,
          this.scope,
          this.ctx.isNextBuild,
          this.ctx.isNextCloudBuild,
          {
            attachedScopes: this.attachedScopes,
            activeWatches: this.activeWatches,
            pendingRpcIds: new Set(this.pendingRpcs.keys()),
            messageKind: 'notification'
          }
        )
        if (!authz.ok) {
          this.postToWindowWithBackpressure({
            type: 'error',
            code: 'forbidden',
            message: authz.message
          })
          return
        }
        this.recordAccessedWorkspace(authz.workspaceId)
        const note: JsonRpcNotification = {
          jsonrpc: JSONRPC_VERSION,
          method: msg.method,
          ...(msg.params !== undefined ? { params: msg.params } : {})
        }
        let noteJson: string
        try {
          noteJson = JSON.stringify(note)
        } catch {
          this.postToWindowWithBackpressure({
            type: 'error',
            code: 'invalid_message',
            message: 'Invalid JSON-RPC notification payload'
          })
          return
        }
        const noteBytes = encodeWireText(noteJson)
        const ackId = this.seqAck.lastReceivedSeqId
        const isControl = CANONICAL_UI_CONTROL_METHODS.has(normalizedMethod)
        const frames = splitIntoWireChunks({
          kind: 'rpc_json',
          streamId: noteBytes.byteLength > 64 * 1024 ? this.allocateStreamId() : 0,
          ackId,
          ...(isControl ? { header: { priority: 'p0' as const } } : {}),
          payload: noteBytes,
          nextSeq: () => this.allocateSeq()
        })
        const res = this.writeWireFramesToSocket(frames, true)
        wroteToSocket = res.wrote
        writeOk = res.allOk
        if (res.wrote) {
          this.seqAck.markAckSent(ackId)
        }
        return
      }
    } finally {
      if (isControlBypass) {
        // Sent on reserved control bypass without charging sender outboundCredit.
      } else if (wroteToSocket && !writeOk) {
        this.inboundCredit.recordConsumed(inboundCost, false)
      } else if (this.waitingForSocketDrain) {
        this.inboundCredit.recordConsumed(inboundCost, false)
      } else {
        const ack = this.inboundCredit.recordConsumed(inboundCost, true)
        if (ack) {
          try {
            this.port.postMessage({ type: 'credit', ...ack })
          } catch {}
        } else if (this.inboundCredit.hasPendingAck) {
          this.scheduleInboundAckFlush()
        }
      }
    }
  }

  private teardownTerminal(reason: string): void {
    this.attachedTerminalIds.clear()
    this.terminalChannel.teardown(reason)
    this.rejectPendingTerminalRpcs(reason)
  }

  private rejectPendingTerminalRpcs(reason: string): void {
    for (const [reqId, pending] of this.pendingTerminalRpcs.entries()) {
      this.pendingTerminalRpcs.delete(reqId)
      clearTimeout(pending.timeout)
      if (!this.closed) {
        this.postToWindowWithBackpressure({
          type: 'rpc-response',
          id: pending.originalId,
          error: { code: -32005, message: reason }
        })
      }
    }
  }

  private writeTerminalMessage(
    message: Record<string, unknown>
  ): 'ok' | 'unavailable' | 'invalid' | 'overflow' {
    const parsed = TerminalClientMessageSchema.safeParse(message)
    if (!parsed.success) return 'invalid'
    return this.terminalChannel.sendBuffered(parsed.data)
  }

  private handleTerminalRequest(
    originalId: RequestId,
    method: typeof METHOD_TERMINAL_LIST | typeof METHOD_TERMINAL_OPEN,
    params: Record<string, unknown>,
    accountEpoch: number,
    workspaceEpoch: number
  ): void {
    const requestId = `t${this.windowId}:${++this.terminalReqSeq}`
    const wireMsg =
      method === METHOD_TERMINAL_LIST
        ? { type: 'list', sessionId: params.sessionId, requestId }
        : {
            type: 'open',
            sessionId: params.sessionId,
            cols: params.cols,
            rows: params.rows,
            requestId
          }

    const timeout = setTimeout(() => {
      const pending = this.pendingTerminalRpcs.get(requestId)
      if (!pending) return
      this.pendingTerminalRpcs.delete(requestId)
      if (!this.closed) {
        this.postToWindowWithBackpressure({
          type: 'rpc-response',
          id: pending.originalId,
          error: { code: -32003, message: 'terminal_request_timeout' }
        })
      }
    }, LOCAL_TERMINAL_REQUEST_TIMEOUT_MS)

    this.pendingTerminalRpcs.set(requestId, {
      originalId,
      method,
      timeout,
      accountEpoch,
      workspaceEpoch
    })

    const writeResult = this.writeTerminalMessage(wireMsg)
    if (writeResult !== 'ok') {
      this.pendingTerminalRpcs.delete(requestId)
      clearTimeout(timeout)
      this.postToWindowWithBackpressure({
        type: 'rpc-response',
        id: originalId,
        error:
          writeResult === 'invalid'
            ? { code: -32602, message: 'Invalid terminal request payload' }
            : {
                code: -32005,
                message:
                  writeResult === 'overflow'
                    ? 'daemon_unavailable:terminal_socket_backpressure'
                    : 'daemon_unavailable:terminal_socket_unavailable'
              }
      })
    }
  }

  private handleTerminalNotification(
    method:
      | typeof METHOD_TERMINAL_ATTACH
      | typeof METHOD_TERMINAL_INPUT
      | typeof METHOD_TERMINAL_RESIZE
      | typeof METHOD_TERMINAL_CLOSE
      | typeof METHOD_TERMINAL_CLOSE_SESSION,
    params: Record<string, unknown>
  ): void {
    let wireMsg: Record<string, unknown>
    if (method === METHOD_TERMINAL_ATTACH) {
      wireMsg = {
        type: 'attach',
        terminalId: params.terminalId,
        cols: params.cols,
        rows: params.rows
      }
    } else if (method === METHOD_TERMINAL_INPUT) {
      wireMsg = { type: 'input', terminalId: params.terminalId, data: params.data }
    } else if (method === METHOD_TERMINAL_RESIZE) {
      wireMsg = {
        type: 'resize',
        terminalId: params.terminalId,
        cols: params.cols,
        rows: params.rows
      }
    } else if (method === METHOD_TERMINAL_CLOSE) {
      wireMsg = { type: 'close', terminalId: params.terminalId }
    } else {
      wireMsg = { type: 'close_session', sessionId: params.sessionId }
    }

    const writeResult = this.writeTerminalMessage(wireMsg)
    if (writeResult === 'ok' && method === METHOD_TERMINAL_ATTACH) {
      this.attachedTerminalIds.add(params.terminalId as string)
    }
    if (writeResult === 'invalid') {
      this.postToWindowWithBackpressure({
        type: 'error',
        code: 'invalid_message',
        message: 'Invalid terminal notification payload'
      })
    } else if (writeResult !== 'ok') {
      this.postToWindowWithBackpressure({
        type: 'rpc-notification',
        method: METHOD_TERMINAL_EVENT,
        params: {
          type: 'error',
          ...(typeof params.terminalId === 'string' ? { terminalId: params.terminalId } : {}),
          code: 'daemon_unavailable',
          message:
            writeResult === 'overflow'
              ? 'terminal_socket_backpressure'
              : 'terminal_socket_unavailable'
        }
      })
    }
  }

  private handleTerminalEvent(event: TerminalServerEvent): void {
    const currentAccountEpoch = this.ctx.getAccountEpoch()
    const currentWorkspaceEpoch = this.ctx.getWorkspaceEpoch()
    const reqId = event.requestId ?? null

    if (reqId && isTerminalResponseEvent(event)) {
      const pending = this.pendingTerminalRpcs.get(reqId)
      if (pending) {
        this.pendingTerminalRpcs.delete(reqId)
        clearTimeout(pending.timeout)
        if (
          pending.accountEpoch !== currentAccountEpoch ||
          pending.workspaceEpoch !== currentWorkspaceEpoch ||
          this.scope.accountEpoch !== currentAccountEpoch ||
          this.scope.workspaceEpoch !== currentWorkspaceEpoch
        ) {
          return
        }
        if (event.type === 'error') {
          this.postToWindowWithBackpressure({
            type: 'rpc-response',
            id: pending.originalId,
            error: {
              code: -32005,
              message: formatTerminalErrorMessage(event.code, event.message)
            }
          })
          return
        }
        if (pending.method === METHOD_TERMINAL_LIST && event.type === 'terminals') {
          this.postToWindowWithBackpressure({
            type: 'rpc-response',
            id: pending.originalId,
            result: event.terminals
          })
          return
        }
        if (pending.method === METHOD_TERMINAL_OPEN && event.type === 'opened') {
          this.attachedTerminalIds.add(event.terminalId)
          this.postToWindowWithBackpressure({
            type: 'rpc-response',
            id: pending.originalId,
            result: {
              terminalId: event.terminalId,
              ...(event.cwd ? { cwd: event.cwd } : {})
            }
          })
          return
        }
        this.postToWindowWithBackpressure({
          type: 'rpc-response',
          id: pending.originalId,
          error: { code: -32603, message: `unexpected_terminal_response:${event.type}` }
        })
        return
      }
    }

    if (
      this.scope.accountEpoch !== currentAccountEpoch ||
      this.scope.workspaceEpoch !== currentWorkspaceEpoch
    ) {
      return
    }
    const terminalId = getTerminalEventId(event)
    if (terminalId && !this.attachedTerminalIds.has(terminalId)) {
      return
    }
    this.postToWindowWithBackpressure({
      type: 'rpc-notification',
      method: METHOD_TERMINAL_EVENT,
      params: event
    })
    if (this.outboundCredit.available <= 0) {
      this.terminalChannel.pause()
    }
    if (event.type === 'exit' && terminalId) {
      this.attachedTerminalIds.delete(terminalId)
    }
  }

  setLocalAgentEnabled(enabled: boolean): void {
    if (this.closed) return
    this.dataPlaneChannel.setEnabled(enabled)
  }

  wakeDataPlane(): void {
    if (this.closed || !this.dataPlaneSubscribed) return
    this.dataPlaneChannel.setEnabled(this.ctx.isLocalAgentEnabled())
    this.dataPlaneChannel.wake()
  }

  private subscribeDataPlane(): void {
    const wasSubscribed = this.dataPlaneSubscribed
    this.dataPlaneSubscribed = true
    if (!wasSubscribed) {
      this.postToWindowWithBackpressure({
        type: 'rpc-notification',
        method: METHOD_LORO_STATUS,
        params: this.dataPlaneChannel.isConnected
      })
    }
    const enabled = this.ctx.isLocalAgentEnabled()
    this.dataPlaneChannel.setEnabled(enabled)
    if (enabled) {
      void this.dataPlaneChannel
        .ensureConnected()
        .catch(() => this.dataPlaneChannel.scheduleRedial())
    }
  }

  private sendDataPlaneMessage(message: Record<string, unknown>): void {
    if (!this.dataPlaneSubscribed) {
      this.subscribeDataPlane()
    }
    const enabled = this.ctx.isLocalAgentEnabled()
    this.dataPlaneChannel.setEnabled(enabled)
    if (!enabled) return
    const parsed = parseDataPlaneClientMessage(message)
    if (!parsed) {
      this.postToWindowWithBackpressure({
        type: 'error',
        code: 'invalid_message',
        message: 'Invalid Loro data-plane message payload'
      })
      return
    }
    if (!this.dataPlaneChannel.isConnected) {
      void this.dataPlaneChannel
        .ensureConnected()
        .catch(() => this.dataPlaneChannel.scheduleRedial())
      return
    }
    const result = this.dataPlaneChannel.write(parsed)
    if (result === 'invalid') {
      this.postToWindowWithBackpressure({
        type: 'error',
        code: 'invalid_message',
        message: 'Invalid Loro data-plane message payload'
      })
    }
  }

  private teardownDataPlane(): void {
    this.dataPlaneSubscribed = false
    this.dataPlaneChannel.teardown()
  }

  advanceWorkspaceEpoch(
    accountEpoch: number,
    prevWorkspaceEpoch: number,
    nextWorkspaceEpoch: number
  ): void {
    if (this.closed) return
    if (
      this.scope.accountEpoch !== accountEpoch ||
      this.scope.workspaceEpoch !== prevWorkspaceEpoch
    ) {
      return
    }
    this.scope.workspaceEpoch = nextWorkspaceEpoch
    for (const pending of this.pendingRpcs.values()) {
      if (pending.accountEpoch === accountEpoch && pending.workspaceEpoch === prevWorkspaceEpoch) {
        pending.workspaceEpoch = nextWorkspaceEpoch
      }
    }
    for (const pending of this.pendingTerminalRpcs.values()) {
      if (pending.accountEpoch === accountEpoch && pending.workspaceEpoch === prevWorkspaceEpoch) {
        pending.workspaceEpoch = nextWorkspaceEpoch
      }
    }
    for (const readFence of this.pendingLocalProjectReads) {
      if (
        readFence.accountEpoch === accountEpoch &&
        readFence.workspaceEpoch === prevWorkspaceEpoch
      ) {
        readFence.workspaceEpoch = nextWorkspaceEpoch
      }
    }
  }

  applyAccessFence(accountEpoch: number, workspaceEpoch: number, reason?: string): void {
    if (this.closed) return
    const invalidatedScopeIds = this.clearScopesAndWatches()
    this.accessedWorkspaceIds.clear()
    for (const [bridgeId, pending] of this.pendingRpcs.entries()) {
      if (pending.accountEpoch !== accountEpoch || pending.workspaceEpoch !== workspaceEpoch) {
        this.pendingRpcs.delete(bridgeId)
      }
    }
    this.teardownTerminal('access_fence_invalidated')
    this.teardownDataPlane()
    for (const scopeId of invalidatedScopeIds) {
      if (
        !this.postControlToWindow({
          type: 'rpc-notification',
          method: METHOD_SCOPE_INVALIDATED,
          params: { scopeId }
        })
      ) {
        return
      }
    }
    this.postToWindowWithBackpressure({
      type: 'fence-updated',
      accountEpoch,
      workspaceEpoch,
      ...(reason ? { reason } : {})
    })
  }

  close(
    notifyServer: boolean,
    closeReason = 'window_closed',
    error?: { code: string; message: string }
  ): void {
    if (this.closed) return
    this.closed = true
    if (error) {
      try {
        this.port.postMessage({ type: 'error', code: error.code, message: error.message })
      } catch {}
    }
    this.waitingForSocketDrain = false
    this.socketDrainArmed = false
    this.outboundCredit.close()
    this.inboundCredit.close()
    this.pendingRpcs.clear()
    this.pendingLocalProjectReads.clear()
    this.clearScopesAndWatches()
    this.accessedWorkspaceIds.clear()
    this.teardownTerminal(closeReason)
    this.teardownDataPlane()

    const sock = this.socket
    this.socket = null
    const wasReady = this.handshakePhase === 'ready'
    this.handshakePhase = 'idle'

    if (sock) {
      try {
        if (notifyServer && wasReady) {
          const closeFrame = encodeWireFrame(
            createControlWireFrame('close', this.seqAck.lastReceivedSeqId, {
              closeReason
            })
          )
          sock.write(closeFrame)
          sock.end()
        } else {
          sock.destroy()
        }
      } catch {
        try {
          sock.destroy()
        } catch {}
      }
    }

    try {
      this.port.close()
    } catch {}
  }
}

export interface AppServerBridgeRuntimeOptions {
  parentPort: BridgeParentPort
  createSocket?: (ipcPath: string) => BridgeSocket
  createTerminalSocket?: (ipcPath: string) => BridgeSocket
  createDataPlaneSocket?: (ipcPath: string) => BridgeSocket
  executeLocalProjectRead?: (request: Record<string, unknown>) => Promise<unknown>
  probePid?: (pid: number) => void
  parentPid?: number
  watchdogIntervalMs?: number
  maxWindowQueueBytes?: number
  maxWindowQueueMessages?: number
  isNextBuild?: boolean
  isNextCloudBuild?: boolean
  exit?: (code: number) => void
}

export interface AppServerBridgeRuntime {
  shutdown(reason?: string): void
}

export function startAppServerBridgeRuntime(
  options: AppServerBridgeRuntimeOptions
): AppServerBridgeRuntime {
  const { parentPort } = options
  const createSocket =
    options.createSocket ?? ((ipcPath: string) => net.createConnection({ path: ipcPath }))
  const createTerminalSocket =
    options.createTerminalSocket ?? ((ipcPath: string) => net.createConnection({ path: ipcPath }))
  const createDataPlaneSocket =
    options.createDataPlaneSocket ?? ((ipcPath: string) => net.createConnection({ path: ipcPath }))
  const probePid = options.probePid ?? ((pid: number) => nodeProcessLive.kill(pid, 0))
  const exit = options.exit ?? ((code: number) => process.exit(code))
  const watchdogIntervalMs = options.watchdogIntervalMs ?? BRIDGE_PARENT_WATCHDOG_INTERVAL_MS
  const maxWindowQueueBytes = options.maxWindowQueueBytes ?? APP_SERVER_PORT_MAX_QUEUE_BYTES
  const maxWindowQueueMessages =
    options.maxWindowQueueMessages ?? APP_SERVER_PORT_MAX_QUEUE_MESSAGES

  const windows = new Map<number, WindowBridgeConnection>()

  let bridgeConfig: BridgeConfig | null = null
  let localAgentEnabled = true
  let cachedMachineId: { token: string; machineId: string } | null = null
  let currentAccountEpoch = 0
  let currentWorkspaceEpoch = 0
  let serverShutdownReported = false
  let shuttingDown = false
  let watchdogTimer: ReturnType<typeof setInterval> | null = null

  const resolveTerminalSocketPath = (): string | null => {
    const runInfo = tryReadLocalDaemonRunFile(bridgeConfig?.daemonRunFilePath)
    const published = runInfo?.terminalSocketPath?.trim()
    if (published) return published
    const fallback = bridgeConfig?.fallbackTerminalSocketPath?.trim()
    return fallback || null
  }

  const resolveDataPlaneEndpoint = (): { socketPath: string; token: string } | null => {
    const runInfo = tryReadLocalDaemonRunFile(bridgeConfig?.daemonRunFilePath)
    if (!runInfo?.dataPlaneSocketPath || !runInfo.token) return null
    return { socketPath: runInfo.dataPlaneSocketPath, token: runInfo.token }
  }

  const probeMachineId = async (runInfo: LocalDaemonRunFile): Promise<string | null> => {
    if (!runInfo.socketPath || !runInfo.token) return null
    if (cachedMachineId && cachedMachineId.token === runInfo.token) {
      return cachedMachineId.machineId
    }
    try {
      const res = await httpJsonOverUds({
        socketPath: runInfo.socketPath,
        method: 'GET',
        path: '/healthz',
        headers: { 'x-lody-local-token': runInfo.token },
        timeoutMs: 2_000
      })
      if (
        res.status >= 200 &&
        res.status < 300 &&
        isPlainObject(res.payload) &&
        res.payload.ok === true &&
        typeof res.payload.machineId === 'string' &&
        res.payload.machineId.length > 0
      ) {
        cachedMachineId = { token: runInfo.token, machineId: res.payload.machineId }
        return res.payload.machineId
      }
    } catch {}
    return null
  }

  const defaultExecuteLocalProjectRead = async (
    request: Record<string, unknown>
  ): Promise<unknown> => {
    const reqType = String(request.type ?? '')
    const runInfo = tryReadLocalDaemonRunFile(bridgeConfig?.daemonRunFilePath)
    if (!runInfo?.controlSocketPath || !runInfo.token) {
      return {
        ok: false,
        type: reqType,
        error: 'daemon_unavailable',
        message: 'The local agent is not running yet. Try again in a moment.'
      }
    }
    const timeoutMs =
      reqType === 'local-project/list-files' ||
      reqType === 'local-project/search-files' ||
      reqType === 'worktree/list-files'
        ? LOCAL_PROJECT_LIST_TIMEOUT_MS
        : LOCAL_PROJECT_READ_TIMEOUT_MS

    const sendOnce = async (machineId: string): Promise<unknown> => {
      const body = JSON.stringify({ ...request, machineId })
      const res = await httpJsonOverUds({
        socketPath: runInfo.controlSocketPath!,
        method: 'POST',
        path: '/project-control',
        headers: {
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(body, 'utf8')),
          'x-lody-local-control': '1',
          'x-lody-local-token': runInfo.token!
        },
        body,
        timeoutMs
      })
      return res.payload
    }

    const explicitMachineId =
      typeof request.machineId === 'string' && request.machineId.trim().length > 0
        ? request.machineId.trim()
        : null
    const machineId = explicitMachineId ?? (await probeMachineId(runInfo))
    if (!machineId) {
      return {
        ok: false,
        type: reqType,
        error: 'daemon_unavailable',
        message: 'The local agent is not running yet. Try again in a moment.'
      }
    }

    try {
      const first = await sendOnce(machineId)
      if (isPlainObject(first) && first.ok === false && first.error === 'machine_mismatch') {
        cachedMachineId = null
        const refreshed = await probeMachineId(runInfo)
        if (refreshed && refreshed !== machineId) {
          return await sendOnce(refreshed)
        }
      }
      return first
    } catch (error) {
      return {
        ok: false,
        type: reqType,
        error: 'daemon_unavailable',
        message: error instanceof Error ? error.message : String(error)
      }
    }
  }

  const executeLocalProjectRead = options.executeLocalProjectRead ?? defaultExecuteLocalProjectRead

  const cleanupWindowEntry = (
    windowId: number,
    notifyServer: boolean,
    expectedPortLeaseId?: string,
    closeReason = 'window_closed'
  ): void => {
    const entry = windows.get(windowId)
    if (!entry) return
    if (expectedPortLeaseId !== undefined && entry.portLeaseId !== expectedPortLeaseId) {
      return
    }
    windows.delete(windowId)
    entry.close(notifyServer, closeReason)
  }

  const dropAllWindows = (
    errorCode?: string,
    errorMessage?: string,
    notifyServer = false,
    closeReason = 'bridge_shutdown'
  ): void => {
    for (const windowId of [...windows.keys()]) {
      const entry = windows.get(windowId)
      windows.delete(windowId)
      if (!entry) continue
      entry.close(
        notifyServer,
        closeReason,
        errorCode && errorMessage ? { code: errorCode, message: errorMessage } : undefined
      )
    }
  }

  const windowContext: WindowBridgeContext = {
    createSocket,
    createTerminalSocket,
    createDataPlaneSocket,
    resolveTerminalSocketPath,
    resolveDataPlaneEndpoint,
    isLocalAgentEnabled: () => localAgentEnabled,
    isNextBuild: options.isNextBuild ?? nextBuild,
    isNextCloudBuild: options.isNextCloudBuild ?? nextCloudBuild,
    executeLocalProjectRead,
    getAccountEpoch: () => currentAccountEpoch,
    getWorkspaceEpoch: () => currentWorkspaceEpoch,
    isShuttingDown: () => shuttingDown,
    maxWindowQueueBytes,
    maxWindowQueueMessages,
    onWindowReady: (windowId, portLeaseId, connectionEpoch, assignedConnectionId) => {
      if (shuttingDown) return
      parentPort.postMessage({
        type: 'bridge:window-ready',
        windowId,
        portLeaseId,
        connectionEpoch,
        assignedConnectionId
      })
    },
    onWindowDisconnected: (windowId, portLeaseId, reason) => {
      if (shuttingDown) return
      parentPort.postMessage({
        type: 'bridge:window-disconnected',
        windowId,
        portLeaseId,
        reason
      })
    },
    onServerShutdown: (reason) => {
      if (serverShutdownReported) return
      serverShutdownReported = true
      dropAllWindows('server_closed', reason)
      if (!shuttingDown) {
        parentPort.postMessage({ type: 'bridge:disconnected', reason })
      }
    },
    onFatal: (code, message) => {
      if (shuttingDown) return
      parentPort.postMessage({ type: 'bridge:fatal', code, message })
      dropAllWindows(code === 'protocol_mismatch' ? 'protocol_error' : code, message)
    }
  }

  const configureBridge = (
    cfg: Extract<MainToBridgeMessage, { type: 'bridge:configure' }>
  ): void => {
    const ipcPath = extractPipeIpcPath(cfg.endpoint)
    currentAccountEpoch = cfg.accountEpoch
    currentWorkspaceEpoch = cfg.workspaceEpoch
    serverShutdownReported = false
    if (typeof cfg.localAgentEnabled === 'boolean') {
      localAgentEnabled = cfg.localAgentEnabled
    }
    bridgeConfig = {
      ipcPath,
      uiToken: cfg.uiToken,
      ...(cfg.clientInstanceId ? { clientInstanceId: cfg.clientInstanceId } : {}),
      ...(cfg.daemonRunFilePath ? { daemonRunFilePath: cfg.daemonRunFilePath } : {}),
      ...(cfg.fallbackTerminalSocketPath
        ? { fallbackTerminalSocketPath: cfg.fallbackTerminalSocketPath }
        : {})
    }
    cachedMachineId = null
    for (const entry of windows.values()) {
      if (entry.isDisconnected) {
        entry.connect(bridgeConfig)
      }
    }
    parentPort.postMessage({
      type: 'bridge:ready',
      connectionEpoch: 0,
      assignedConnectionId: cfg.clientInstanceId ?? 'app-server-bridge'
    })
  }

  const handleAttachWindow = (
    windowId: number,
    scope: AppServerWindowScope,
    port: BridgeMessagePort | undefined,
    portLeaseId?: string
  ): void => {
    if (!port) return
    if (shuttingDown) {
      try {
        port.close()
      } catch {}
      return
    }
    if (windows.has(windowId)) {
      cleanupWindowEntry(windowId, true)
    }
    const leaseId = portLeaseId ?? randomUUID()
    const entry = new WindowBridgeConnection(windowId, leaseId, port, scope, windowContext)
    windows.set(windowId, entry)

    port.on('message', (event) => {
      entry.handleWindowMessage(event.data)
    })
    port.on('close', () => {
      cleanupWindowEntry(windowId, true, leaseId)
    })
    port.start()

    if (bridgeConfig) {
      entry.connect(bridgeConfig)
    }
  }

  const handleAccessFence = (
    accountEpoch: number,
    workspaceEpoch: number,
    reason?: string,
    workspaceId?: string
  ): void => {
    if (accountEpoch < currentAccountEpoch || workspaceEpoch < currentWorkspaceEpoch) {
      return
    }
    if (accountEpoch === currentAccountEpoch && workspaceEpoch === currentWorkspaceEpoch) {
      return
    }
    const accountEpochChanged = accountEpoch !== currentAccountEpoch
    const prevWorkspaceEpoch = currentWorkspaceEpoch
    const scopedWorkspaceId =
      !accountEpochChanged && typeof workspaceId === 'string' && workspaceId.trim().length > 0
        ? workspaceId.trim()
        : undefined
    currentAccountEpoch = accountEpoch
    currentWorkspaceEpoch = workspaceEpoch

    const fencedWindowIds: number[] = []
    for (const entry of windows.values()) {
      if (scopedWorkspaceId && !entry.hasAccessedWorkspace(scopedWorkspaceId)) {
        entry.advanceWorkspaceEpoch(currentAccountEpoch, prevWorkspaceEpoch, currentWorkspaceEpoch)
        continue
      }
      entry.applyAccessFence(currentAccountEpoch, currentWorkspaceEpoch, reason)
      fencedWindowIds.push(entry.windowId)
    }
    if (!shuttingDown) {
      parentPort.postMessage({
        type: 'bridge:access-fence-applied',
        accountEpoch: currentAccountEpoch,
        workspaceEpoch: currentWorkspaceEpoch,
        fencedWindowIds,
        ...(scopedWorkspaceId ? { workspaceId: scopedWorkspaceId } : {}),
        ...(reason ? { reason } : {})
      })
    }
  }

  const shutdown = (reason = 'bridge_shutdown'): void => {
    if (shuttingDown) return
    shuttingDown = true
    if (watchdogTimer !== null) {
      clearInterval(watchdogTimer)
      watchdogTimer = null
    }
    dropAllWindows('shutdown', reason, true, reason)
  }

  parentPort.on('message', (event) => {
    const msg = event.data as MainToBridgeMessage | null | undefined
    if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return
    switch (msg.type) {
      case 'bridge:configure':
        configureBridge(msg)
        break
      case 'bridge:data-plane-control':
        if (typeof msg.enabled === 'boolean') {
          localAgentEnabled = msg.enabled
          for (const entry of windows.values()) {
            entry.setLocalAgentEnabled(localAgentEnabled)
          }
        }
        if (msg.wake) {
          for (const entry of windows.values()) {
            entry.wakeDataPlane()
          }
        }
        break
      case 'attach-window':
        handleAttachWindow(msg.windowId, msg.scope, event.ports?.[0], msg.portLeaseId)
        break
      case 'detach-window':
        cleanupWindowEntry(msg.windowId, true, msg.portLeaseId, msg.reason ?? 'window_detached')
        break
      case 'bridge:access-fence':
        handleAccessFence(msg.accountEpoch, msg.workspaceEpoch, msg.reason, msg.workspaceId)
        break
      case 'bridge:shutdown':
        shutdown('main_shutdown')
        exit(0)
        break
    }
  })

  const parentPid =
    options.parentPid ??
    (process.env.LODY_BRIDGE_PARENT_PID ? Number(process.env.LODY_BRIDGE_PARENT_PID) : undefined)
  if (parentPid !== undefined && Number.isInteger(parentPid) && parentPid > 0) {
    watchdogTimer = setInterval(() => {
      try {
        probePid(parentPid)
      } catch (err) {
        const errno = (err as NodeJS.ErrnoException)?.code
        if (errno === 'ESRCH') {
          shutdown('parent_process_gone')
          exit(0)
        }
      }
    }, watchdogIntervalMs)
    watchdogTimer.unref?.()
  }

  parentPort.postMessage({ type: 'bridge:ipc-ready' })

  return { shutdown }
}

const runtimeParentPort = (process as unknown as { parentPort?: BridgeParentPort }).parentPort
if (runtimeParentPort) {
  startAppServerBridgeRuntime({
    parentPort: runtimeParentPort
  })
}
