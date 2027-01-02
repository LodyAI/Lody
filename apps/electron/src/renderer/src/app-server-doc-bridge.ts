import { formatE2eeDeviceLabel } from '@lody/shared/e2ee-device-notes'
import {
  JSONRPC_ERROR_CODES,
  METHOD_CLIENT_EXECUTE,
  WINDOW_CONNECTION_LOST
} from '@lody/shared/app-server-wire'
import { base64ToBytes, bytesToBase64 } from '@lody/shared/local-loro-data-plane'
import type { CanonicalNavigationTransport } from '@lody/components/hooks/use-navigation-view'
import type {
  CanonicalWorkspaceCommandTransport,
  CanonicalWorkspaceDataTransport,
  CanonicalWorkspaceInputTransport,
  CanonicalWorkspaceTransportProvider
} from '@lody/components/providers/canonical-app-server-registry'
import type { CanonicalCloudTransport } from '@lody/components/providers/canonical-cloud-registry'
import type { CanonicalDocTransport } from '@lody/components/providers/canonical-doc-registry'
import type { CanonicalHistoryTransport } from '@lody/components/providers/canonical-next-history-reader'
import {
  AppServerBridgeClient,
  BridgePortAcquireRejectedError,
  BridgePortClosedError,
  BridgeRpcClientError,
  type BridgeFenceEvent,
  type BridgeNotificationEvent
} from './app-server-bridge-client'
import { createCanonicalCloudTransport } from './app-server-canonical-cloud'
import { createCanonicalDocTransport } from './app-server-canonical-doc'
import {
  CanonicalClientError,
  createCanonicalWorkspaceClient,
  type CanonicalBridgeLike,
  type CanonicalSendMode,
  type CanonicalWasmModuleLike,
  type CanonicalWorkspaceClient
} from './app-server-canonical-client'
import { createAppServerTerminalAndFilesBridge } from './app-server-terminal-files'
import { createAppServerWorkspace, WORKSPACE_CHANNEL_PREFIX } from './app-server-workspace'

export type AppServerClientCommand =
  | {
      readonly domain: 'e2ee'
      readonly action: string
      readonly workspace_id: string
      readonly payload?: unknown
    }
  | {
      readonly domain: 'extended'
      readonly namespace: 'desktopWorkspace'
      readonly action: string
      readonly schema_version: number
      readonly payload: unknown
    }

export interface RendererIpcFallback {
  readonly privateSessions?: boolean
  readonly ownerRemovalRotatesKey?: boolean
  readonly nativeWorkspaceMeta?: boolean
  readonly appServerStreams?: boolean
  invoke(channel: string, ...args: unknown[]): Promise<unknown>
  on(channel: string, listener: (payload: unknown) => void): () => void
  send(channel: string, payload?: unknown): void
  acquireBridgePort?: (nonce: string) => void
  subscribeBridgePortReissue?: () => () => void
}

function toUint8ArrayView(bytes: ArrayBufferView): Uint8Array {
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asRecord(value: unknown): Record<string, unknown> {
  return (value ?? {}) as Record<string, unknown>
}

function plainObjectArg([input]: readonly unknown[]): Record<string, unknown> {
  return isPlainObject(input) ? input : {}
}

function emptyPayload(): Record<string, unknown> {
  return {}
}

function hintsPayload(hints: unknown): Record<string, unknown> {
  return Array.isArray(hints) ? { hints } : {}
}

function methodOptions(args: readonly unknown[], startIndex: number): Record<string, unknown> {
  const method = args[startIndex]
  const options = args[startIndex + 1]
  return {
    ...(typeof method === 'string' ? { method } : {}),
    ...(options && typeof options === 'object' ? { options } : {})
  }
}

function methodOptionsPayload(
  startIndex: number
): (args: readonly unknown[]) => Record<string, unknown> {
  return (args) => methodOptions(args, startIndex)
}

function normalizeAlreadyMember(error: unknown): never {
  // The join page tells this apart from other failures by the bare code.
  if (error instanceof Error && /\balready_member\b/.test(error.message)) {
    throw new Error('already_member')
  }
  throw error
}

function extractWorkspaceIdArg(arg: unknown): string | undefined {
  if (typeof arg === 'string') {
    const trimmed = arg.trim()
    return trimmed.length > 0 ? trimmed : undefined
  }
  if (isPlainObject(arg)) {
    const raw = arg.workspaceId ?? arg.workspace_id
    if (typeof raw === 'string') {
      const trimmed = raw.trim()
      return trimmed.length > 0 ? trimmed : undefined
    }
  }
  return undefined
}

function requireNonEmptyString(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error('e2ee_invalid-input')
  }
  return value
}

const E2EE_ACCESS_LOST_CHANNEL = 'e2ee.accessLost'
const E2EE_SEALING_HELD_CHANNEL = 'e2ee.sealingHeld'
const E2EE_RECOVERY_PROGRESS_CHANNEL = 'e2ee.recoveryProgress'
const E2EE_ACCOUNT_WORKSPACE_SENTINEL = '__account__'
const E2EE_RECOVERY_LONG_TIMEOUT_MS = 30 * 60 * 1000

const DESKTOP_PLATFORM_OS_LABELS: Readonly<Record<string, string>> = {
  darwin: 'macOS',
  win32: 'Windows',
  linux: 'Linux'
}

function defaultDesktopDeviceLabel(): string | undefined {
  const platform =
    typeof window !== 'undefined'
      ? (
          window as {
            __LODY_PLATFORM__?: {
              machineName?: string
              os?: string
              osVersion?: string
            }
          }
        ).__LODY_PLATFORM__
      : undefined
  if (!platform) return undefined
  return formatE2eeDeviceLabel({
    name: platform.machineName,
    os: platform.os ? (DESKTOP_PLATFORM_OS_LABELS[platform.os] ?? platform.os) : undefined,
    osVersion: platform.osVersion
  })
}

async function attachExpectedAccountId(
  input: Record<string, unknown>,
  fallbackIpc: RendererIpcFallback
): Promise<Record<string, unknown>> {
  const next = { ...input }
  if (typeof next.expectedAccountId !== 'string' && typeof next.accountId !== 'string') {
    const loginState = (await fallbackIpc.invoke('auth.getLoginState').catch(() => null)) as {
      phase?: string
      session?: { user?: { id?: string } } | null
    } | null
    const userId = loginState?.phase === 'authenticated' ? loginState.session?.user?.id : undefined
    if (typeof userId === 'string' && userId.trim().length > 0) {
      next.expectedAccountId = userId.trim()
    }
  }
  return next
}

interface E2eeRouteContext {
  readonly execute: <TResult = unknown>(
    action: string,
    workspaceId: string,
    payload: unknown,
    timeoutMs?: number
  ) => Promise<TResult>
  readonly fallbackIpc: RendererIpcFallback
  readonly openedE2ee: Map<string, Map<string, Record<string, unknown>>>
  readonly forgetWorkspace: (workspaceId: string) => void
  readonly emitRecoveryProgress: (payload: unknown) => void
}

type E2eeMethodHandler = (
  args: readonly unknown[],
  ctx: E2eeRouteContext
) => Promise<unknown> | unknown

interface E2eeRouteOptions {
  readonly timeoutMs?: number
  readonly invalidError?: string
  readonly void?: boolean
  readonly map?: (result: unknown) => unknown
  readonly mapError?: (error: unknown) => never
}

function runRoute(
  action: string,
  workspaceId: string,
  payload: unknown,
  ctx: E2eeRouteContext,
  options?: E2eeRouteOptions
): Promise<unknown> {
  const pending = ctx.execute(action, workspaceId, payload, options?.timeoutMs)
  const handled = options?.mapError ? pending.catch(options.mapError) : pending
  if (options?.void) return handled.then(() => undefined)
  if (options?.map) return handled.then(options.map)
  return handled
}

function workspaceRoute(
  action: string,
  buildPayload: (args: readonly unknown[]) => unknown,
  options?: E2eeRouteOptions
): E2eeMethodHandler {
  return (args, ctx) => {
    const workspaceId = extractWorkspaceIdArg(args[0])
    if (!workspaceId) throw new Error(options?.invalidError ?? 'e2ee_invalid-input')
    return runRoute(action, workspaceId, buildPayload(args), ctx, options)
  }
}

function accountRoute(
  action: string,
  buildPayload: (args: readonly unknown[]) => unknown,
  options?: E2eeRouteOptions
): E2eeMethodHandler {
  return (args, ctx) =>
    runRoute(action, E2EE_ACCOUNT_WORKSPACE_SENTINEL, buildPayload(args), ctx, options)
}

function memberRoute(
  action: string,
  buildPayload: (args: readonly unknown[]) => Record<string, unknown>,
  options?: { readonly void?: boolean }
): E2eeMethodHandler {
  return workspaceRoute(action, buildPayload, {
    void: options?.void,
    mapError: normalizeAlreadyMember
  })
}

function recoveryAccountRoute(
  action: string,
  buildPayload: (args: readonly unknown[]) => unknown
): E2eeMethodHandler {
  return accountRoute(action, buildPayload, { timeoutMs: E2EE_RECOVERY_LONG_TIMEOUT_MS })
}

const E2EE_METHOD_ROUTES: Readonly<Record<string, E2eeMethodHandler>> = {
  // Lifecycle & ledger
  prepareCreation: accountRoute('desktop_prepare_creation', ([input]) => asRecord(input)),
  recordCreated: workspaceRoute('desktop_record_created', ([input]) => asRecord(input), {
    void: true
  }),
  open: async (args, ctx) => {
    const workspaceId = extractWorkspaceIdArg(args[0])
    if (!workspaceId) throw new Error('e2ee_invalid-input')
    const input = {
      ...(args[1] !== undefined ? { observed: args[1] } : {}),
      ...(typeof args[2] === 'string' ? { expectedAccountId: args[2] } : {}),
      ...(typeof args[3] === 'string' ? { readerOwner: args[3] } : {})
    }
    const opened = await ctx.execute<{ readerOwner?: unknown } | undefined>(
      'desktop_open',
      workspaceId,
      input
    )
    const resolvedOwner =
      typeof opened?.readerOwner === 'string'
        ? opened.readerOwner
        : typeof input.readerOwner === 'string'
          ? input.readerOwner
          : undefined
    const leaseKey = resolvedOwner ?? ''
    const savedInput = resolvedOwner ? { ...input, readerOwner: resolvedOwner } : input
    let leases = ctx.openedE2ee.get(workspaceId)
    if (!leases) {
      leases = new Map()
      ctx.openedE2ee.set(workspaceId, leases)
    }
    leases.set(leaseKey, savedInput)
    return opened
  },
  close: async (args, ctx) => {
    const workspaceId = extractWorkspaceIdArg(args[0])
    if (!workspaceId) throw new Error('e2ee_invalid-input')
    const readerOwner = typeof args[2] === 'string' ? args[2] : undefined
    await ctx.execute('desktop_close', workspaceId, {
      ...(typeof args[1] === 'string' ? { expectedAccountId: args[1] } : {}),
      ...(readerOwner !== undefined ? { readerOwner } : {})
    })
    return undefined
  },
  status: workspaceRoute('desktop_status', emptyPayload),
  refresh: workspaceRoute('desktop_refresh', ([, opts]) => (isPlainObject(opts) ? opts : {})),
  readIdentity: workspaceRoute('desktop_read_identity', ([input]) => asRecord(input)),
  upgradeHalt: workspaceRoute('desktop_upgrade_halt', emptyPayload, {
    map: (res) => {
      const value = (res as { upgradeRequiredAt?: number | null } | undefined)?.upgradeRequiredAt
      return typeof value === 'number' ? value : null
    }
  }),
  ingestLedgerRecords: workspaceRoute('desktop_ingest_ledger_records', ([, page]) => ({ page })),
  ledgerView: workspaceRoute('desktop_ledger_view', emptyPayload),
  resetIdentity: async (args, ctx) => {
    const raw = asRecord(args[0])
    const workspaceId = extractWorkspaceIdArg(raw) ?? E2EE_ACCOUNT_WORKSPACE_SENTINEL
    const input = await attachExpectedAccountId(raw, ctx.fallbackIpc)
    return await ctx.execute('desktop_reset_identity', workspaceId, input)
  },

  // Content streams & payload crypto
  contentStreamsToken: workspaceRoute(
    'desktop_content_streams_token',
    ([, rejectedToken, rpcOnly]) => ({
      ...(typeof rejectedToken === 'string' && rejectedToken.length > 0 ? { rejectedToken } : {}),
      ...(rpcOnly === true ? { rpcOnly: true } : {})
    })
  ),
  privateSession: workspaceRoute('desktop_private', ([, input]) => input),
  seal: async (args, ctx) => {
    const workspaceId = extractWorkspaceIdArg(args[0])
    const input = asRecord(args[1]) as {
      epoch?: number
      room?: unknown
      context?: unknown
      plaintext?: ArrayBufferView
      additionalData?: ArrayBufferView
    }
    if (!workspaceId || !input.plaintext || !input.additionalData) {
      throw new Error('e2ee_invalid-input')
    }
    const res = await ctx.execute<{ headerB64: string; sealedB64: string }>(
      'desktop_seal',
      workspaceId,
      {
        epoch: input.epoch,
        room: input.room,
        context: input.context,
        plaintextB64: bytesToBase64(toUint8ArrayView(input.plaintext)),
        additionalDataB64: bytesToBase64(toUint8ArrayView(input.additionalData))
      }
    )
    return {
      header: base64ToBytes(res.headerB64),
      sealed: base64ToBytes(res.sealedB64)
    }
  },
  openContent: async (args, ctx) => {
    const workspaceId = extractWorkspaceIdArg(args[0])
    const input = asRecord(args[1]) as {
      room?: unknown
      context?: unknown
      sealed?: ArrayBufferView
      header?: ArrayBufferView
      additionalData?: ArrayBufferView
    }
    if (!workspaceId || !input.sealed || !input.header || !input.additionalData) {
      throw new Error('e2ee_invalid-input')
    }
    const res = await ctx.execute<{ plaintextB64: string }>('desktop_open_content', workspaceId, {
      room: input.room,
      context: input.context,
      sealedB64: bytesToBase64(toUint8ArrayView(input.sealed)),
      headerB64: bytesToBase64(toUint8ArrayView(input.header)),
      additionalDataB64: bytesToBase64(toUint8ArrayView(input.additionalData))
    })
    return base64ToBytes(res.plaintextB64)
  },

  // Signed RPC & dispatch
  prepareDispatch: workspaceRoute('desktop_prepare_dispatch', ([, targetMachineId, input]) => ({
    targetMachineId: requireNonEmptyString(targetMachineId),
    input
  })),
  acceptDispatchResponse: workspaceRoute(
    'desktop_accept_dispatch_response',
    ([, targetMachineId, input, frameHex]) => ({
      targetMachineId: requireNonEmptyString(targetMachineId),
      input,
      frameHex: requireNonEmptyString(frameHex)
    })
  ),
  prepareFeatureRpc: workspaceRoute('desktop_prepare_feature_rpc', ([, input]) => ({ input })),
  acceptFeatureRpcResponse: workspaceRoute(
    'desktop_accept_feature_rpc_response',
    ([, input, frameHex]) => ({ input, frameHex: requireNonEmptyString(frameHex) }),
    { map: (res) => (res as { response: unknown } | undefined)?.response }
  ),
  signPermissionResponse: workspaceRoute(
    'desktop_sign_permission_response',
    ([, input]) => ({ input }),
    { map: (res) => (res as { e2eeIntent: string }).e2eeIntent }
  ),
  signScheduleDeclaration: workspaceRoute(
    'desktop_sign_schedule_declaration',
    ([, doc, manualRunKey]) => ({
      document: doc,
      ...(typeof manualRunKey === 'string' ? { manualRunKey } : {})
    }),
    { map: (res) => (res as { e2eeIntent: string }).e2eeIntent }
  ),
  signForkClaimResolution: workspaceRoute('desktop_sign_fork_claim_resolution', ([, input]) => ({
    input
  })),

  // Local agent pairing
  prepareLocalAgent: workspaceRoute('desktop_prepare_local_agent', emptyPayload),
  admitLocalAgent: async (args, ctx) => {
    const workspaceId = extractWorkspaceIdArg(args[0])
    if (!workspaceId) throw new Error('e2ee_invalid-input')
    const pairingSessionId = requireNonEmptyString(args[1])
    const res = await ctx.execute('desktop_admit_local_agent', workspaceId, { pairingSessionId })
    void ctx.fallbackIpc.invoke('cli.getState').catch(() => {})
    return res
  },
  resetLocalAgent: async (args, ctx) => {
    const raw = asRecord(args[0])
    const workspaceId = extractWorkspaceIdArg(raw)
    if (!workspaceId) throw new Error('e2ee_invalid-input')
    const input = await attachExpectedAccountId(raw, ctx.fallbackIpc)
    await ctx.execute('desktop_reset_local_agent', workspaceId, input)
    void ctx.fallbackIpc.invoke('cli.getState').catch(() => {})
    return undefined
  },

  // Account pairing
  requestAccountPairing: accountRoute('desktop_request_account_pairing', ([raw, hints]) => {
    const input = asRecord(raw)
    const explicitName =
      typeof input.deviceName === 'string' && input.deviceName.trim().length > 0
        ? input.deviceName
        : undefined
    const deviceName = explicitName ?? defaultDesktopDeviceLabel()
    return {
      ...input,
      ...(deviceName ? { deviceName } : {}),
      ...hintsPayload(hints)
    }
  }),
  accountPairingRequest: accountRoute('desktop_account_pairing_request', ([hints]) =>
    hintsPayload(hints)
  ),
  cancelAccountPairing: accountRoute('desktop_cancel_account_pairing', plainObjectArg, {
    void: true
  }),
  accountPairingCode: accountRoute('desktop_account_pairing_code', emptyPayload),
  inspectAccountPairing: accountRoute(
    'desktop_inspect_account_pairing',
    ([pairingString, hints]) => ({
      pairingString: requireNonEmptyString(pairingString),
      ...hintsPayload(hints)
    })
  ),
  approveAccountPairing: accountRoute('desktop_approve_account_pairing', ([input, hints]) => ({
    ...asRecord(input),
    ...hintsPayload(hints)
  })),
  declineAccountPairing: accountRoute(
    'desktop_decline_account_pairing',
    ([input, hints]) => ({ ...asRecord(input), ...hintsPayload(hints) }),
    { void: true }
  ),

  // iroh is unavailable in Rust mode without falling back to Electron Main.
  irohReady: () => false,
  irohPath: () => 'none',
  irohCall: () => {
    throw new Error('e2ee_iroh_unavailable')
  },

  // Device management
  managementState: workspaceRoute('desktop_management_state', emptyPayload),
  updateKeys: workspaceRoute('desktop_update_keys', emptyPayload, { void: true }),
  revokeDevice: workspaceRoute(
    'desktop_revoke_device',
    ([, signingPublicKey, conf]) => ({
      signingPublicKey: requireNonEmptyString(signingPublicKey),
      confirmedRecoveryOnly:
        (conf as { confirmedRecoveryOnly?: unknown } | null | undefined)?.confirmedRecoveryOnly ===
        true
    }),
    { void: true }
  ),
  revokeDeviceAndRotate: workspaceRoute(
    'desktop_revoke_device_and_rotate',
    ([, signingPublicKey]) => ({
      signingPublicKey: requireNonEmptyString(signingPublicKey)
    }),
    { void: true }
  ),

  // Account security & member management
  recentAccountSecurityEvents: accountRoute('desktop_recent_account_security_events', emptyPayload),
  createMemberInvitation: memberRoute('desktop_create_member_invitation', ([input]) => {
    const { mode, email } = asRecord(input)
    return { mode, email }
  }),
  revokeMemberInvitation: memberRoute('desktop_revoke_member_invitation', ([, token]) => ({
    token
  })),
  prepareMemberJoin: memberRoute('desktop_prepare_member_join', ([offer, options]) => ({
    offer,
    linkSecret: (options as { linkSecret?: unknown } | undefined)?.linkSecret
  })),
  claimMemberJoin: memberRoute('desktop_claim_member_join', ([, requestId, recoveryAnchor]) => ({
    requestId,
    recoveryAnchor
  })),
  pendingMemberJoin: memberRoute('desktop_pending_member_join', emptyPayload),
  cancelPendingMemberJoin: memberRoute(
    'desktop_cancel_pending_member_join',
    ([, expectedRequestId]) => ({ expectedRequestId })
  ),
  memberJoinRequests: memberRoute('desktop_member_join_requests', emptyPayload),
  approveMemberJoin: memberRoute('desktop_approve_member_join', ([, requestId, mode]) => ({
    requestId,
    mode
  })),
  rejectMemberJoin: memberRoute('desktop_reject_member_join', ([, requestId]) => ({ requestId })),
  memberKeyDeliveries: memberRoute('desktop_member_key_deliveries', emptyPayload),
  retryMemberKeyDelivery: memberRoute('desktop_retry_member_key_delivery', ([, requestId]) => ({
    requestId
  })),
  removeMember: memberRoute('desktop_remove_member', ([, membershipId]) => ({ membershipId }), {
    void: true
  }),
  setMemberRole: memberRoute(
    'desktop_set_member_role',
    ([, membershipId, role]) => ({ membershipId, role }),
    { void: true }
  ),
  transferOwnership: memberRoute(
    'desktop_transfer_ownership',
    ([, membershipId]) => ({ membershipId }),
    { void: true }
  ),

  // Recovery vault & passkeys
  recoveryReplacementPlan: accountRoute('desktop_recovery_replacement_plan', emptyPayload),
  recoveryPasskeyAvailable: accountRoute('desktop_recovery_passkey_available', emptyPayload, {
    map: (res) => Boolean((res as { available?: boolean } | undefined)?.available)
  }),
  recoveryPasskeyDefaultLabel: accountRoute(
    'desktop_recovery_passkey_default_label',
    emptyPayload,
    {
      map: (res) => {
        const label = (res as { label?: string } | undefined)?.label
        return typeof label === 'string' && label.length > 0 ? label : 'This device'
      }
    }
  ),
  createRecoveryVault: recoveryAccountRoute('desktop_create_recovery_vault', plainObjectArg),
  saveRecoveryVaultFile: recoveryAccountRoute(
    'desktop_save_recovery_vault_file',
    methodOptionsPayload(0)
  ),
  setRecoveryPassword: recoveryAccountRoute('desktop_set_recovery_password', plainObjectArg),
  removeRecoveryPassword: recoveryAccountRoute(
    'desktop_remove_recovery_password',
    methodOptionsPayload(0)
  ),
  setupWorkspaceRecovery: workspaceRoute(
    'desktop_setup_workspace_recovery',
    methodOptionsPayload(1),
    {
      timeoutMs: E2EE_RECOVERY_LONG_TIMEOUT_MS,
      invalidError: 'e2ee_recovery_invalid-input'
    }
  ),
  setupRecoveryForWorkspaces: recoveryAccountRoute(
    'desktop_setup_recovery_for_workspaces',
    (args) => ({
      workspaceIds: args[0],
      ...methodOptions(args, 1)
    })
  ),
  listRecoveryPasskeys: recoveryAccountRoute(
    'desktop_list_recovery_passkeys',
    methodOptionsPayload(0)
  ),
  addRecoveryPasskey: recoveryAccountRoute('desktop_add_recovery_passkey', (args) => ({
    label: args[0],
    ...methodOptions(args, 1)
  })),
  removeRecoveryPasskey: recoveryAccountRoute('desktop_remove_recovery_passkey', (args) => ({
    entryId: args[0],
    ...methodOptions(args, 1)
  })),
  beginRecoveryReplacement: recoveryAccountRoute(
    'desktop_begin_recovery_replacement',
    emptyPayload
  ),
  replaceRecoveryVault: recoveryAccountRoute('desktop_replace_recovery_vault', plainObjectArg),
  continueRecoveryReplacement: recoveryAccountRoute(
    'desktop_continue_recovery_replacement',
    plainObjectArg
  ),
  abandonRecoveryReplacement: recoveryAccountRoute(
    'desktop_abandon_recovery_replacement',
    emptyPayload
  ),
  inspectRecoveryFile: recoveryAccountRoute('desktop_inspect_recovery_file', emptyPayload),
  restoreFromRecoveryFile: async (args, ctx) => {
    const operationId = typeof args[2] === 'string' ? args[2] : undefined
    const restored = await ctx.execute<{
      outcome?: string
      results?: readonly unknown[]
    }>(
      'desktop_restore_from_recovery_file',
      E2EE_ACCOUNT_WORKSPACE_SENTINEL,
      {
        ...methodOptions(args, 0),
        ...(operationId ? { operationId } : {})
      },
      E2EE_RECOVERY_LONG_TIMEOUT_MS
    )
    if (operationId && restored?.outcome === 'restored' && Array.isArray(restored.results)) {
      for (const result of restored.results) {
        ctx.emitRecoveryProgress({ operationId, result })
      }
    }
    return restored
  },

  // Machine sharing & remote machine pairing
  readMachineSharing: memberRoute('desktop_read_machine_sharing', ([, machineId]) => ({
    machineId
  })),
  updateMachineSharing: memberRoute(
    'desktop_update_machine_sharing',
    ([, machineId, generation, requestId, change]) => ({
      machineId,
      generation,
      requestId,
      change
    })
  ),
  beginRemoteMachinePairing: memberRoute('desktop_begin_remote_machine_pairing', () => {
    // The pairing command names the backend the remote machine talks to.
    const endpoints = (
      globalThis as { __LODY_CLOUD_ENDPOINTS__?: Readonly<Record<string, string>> }
    ).__LODY_CLOUD_ENDPOINTS__
    return {
      deploymentUrl: endpoints?.VITE_CONVEX_DEPLOY_URL,
      ingressUrl: endpoints?.VITE_SERVER_URL
    }
  }),
  inspectRemoteMachinePairing: memberRoute(
    'desktop_inspect_remote_machine_pairing',
    ([, pairingSessionId]) => ({ pairingSessionId })
  ),
  approveRemoteMachinePairing: memberRoute(
    'desktop_approve_remote_machine_pairing',
    ([, pairingSessionId, summary]) => ({ pairingSessionId, summary })
  ),
  cancelRemoteMachinePairing: memberRoute(
    'desktop_cancel_remote_machine_pairing',
    ([, pairingSessionId]) => ({ pairingSessionId })
  )
}

export const E2EE_BRIDGE_ALLOWED_METHODS: ReadonlySet<string> = new Set(
  Object.keys(E2EE_METHOD_ROUTES)
)

function normalizeAppServerE2eeError(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error ?? '')
  const matched = /\b(e2ee_[a-zA-Z0-9_-]+)\b/.exec(message)
  if (matched) {
    const code = matched[1]!
    return Object.assign(new Error(code), {
      code: code.slice('e2ee_'.length),
      cause: error
    })
  }
  return error instanceof Error ? error : new Error(message || 'e2ee_host_operation_failed')
}

function translateE2eePushNotification(event: BridgeNotificationEvent): {
  channel: typeof E2EE_ACCESS_LOST_CHANNEL | typeof E2EE_SEALING_HELD_CHANNEL
  payload: Record<string, unknown>
} | null {
  if (event.method !== 'desktop-workspace/event') return null
  const params = event.params as { channel?: unknown; payload?: unknown } | null | undefined
  if (params?.channel !== 'e2ee') return null
  const payload = params.payload as Record<string, unknown> | null | undefined
  if (!payload || typeof payload !== 'object') return null
  const workspaceId = typeof payload.workspaceId === 'string' ? payload.workspaceId : ''
  if (!workspaceId) return null
  if (payload.kind === 'accessLost') {
    return { channel: E2EE_ACCESS_LOST_CHANNEL, payload: { workspaceId } }
  }
  if (payload.kind === 'sealingHeld' && typeof payload.held === 'boolean') {
    return { channel: E2EE_SEALING_HELD_CHANNEL, payload: { workspaceId, held: payload.held } }
  }
  return null
}

export interface CanonicalWorkspaceClientRegistry {
  getClient(workspaceId: string): Promise<CanonicalWorkspaceClient>
  createHistoryTransport(workspaceId: string, sessionId: string): CanonicalHistoryTransport
  createInputTransport(workspaceId: string): CanonicalWorkspaceInputTransport
  createNavigationTransport(workspaceId: string): CanonicalNavigationTransport
  createWorkspaceDataTransport(workspaceId: string): CanonicalWorkspaceDataTransport
  createWorkspaceCommandTransport(workspaceId: string): CanonicalWorkspaceCommandTransport
  forgetWorkspace(workspaceId: string): void
  dispose(): void
  readonly provider: CanonicalWorkspaceTransportProvider
}

function assertCanonicalWorkspaceMatch(
  requestedWorkspaceId: string,
  boundWorkspaceId: string
): void {
  if (requestedWorkspaceId !== boundWorkspaceId) {
    throw new Error(
      `canonical_workspace_scope_mismatch:${requestedWorkspaceId}:${boundWorkspaceId}`
    )
  }
}

export function isLocalCanonicalWorkspaceId(workspaceId: string): boolean {
  const trimmed = workspaceId.trim()
  return trimmed === 'local' || trimmed.startsWith('lw_')
}

const DEFAULT_CANONICAL_REBIND_WAIT_MS = 15_000
const MAX_CANONICAL_REBIND_ATTEMPTS = 3

const PERMANENT_ATTACH_DENIAL_RE =
  /\boutside the window scope\b|\bmember[_-]removed\b|\bworkspace[_-]removed\b|\bnot[_ ]a[_ ]member\b|\bdevice[_-]revoked\b|\baccount[_-]mismatch\b|\brevoked:/i

function isConfirmedUnauthorizedAttachError(error: unknown): boolean {
  if (error instanceof CanonicalClientError) {
    return error.code === 'unauthorized'
  }
  if (error instanceof BridgeRpcClientError) {
    if (error.code === WINDOW_CONNECTION_LOST) return false
    if (
      error.code === JSONRPC_ERROR_CODES.UNAUTHORIZED ||
      error.code === JSONRPC_ERROR_CODES.FORBIDDEN
    ) {
      return true
    }
    if (error.code === JSONRPC_ERROR_CODES.NOT_FOUND && /workspace/i.test(error.message)) {
      return true
    }
    return PERMANENT_ATTACH_DENIAL_RE.test(error.message)
  }
  return false
}

function isTransientRebindAttachError(error: unknown): boolean {
  if (error instanceof BridgePortClosedError) return true
  if (error instanceof BridgeRpcClientError) {
    return (
      error.code === WINDOW_CONNECTION_LOST ||
      error.code === JSONRPC_ERROR_CODES.BUSY ||
      error.code === JSONRPC_ERROR_CODES.TIMEOUT ||
      error.code === JSONRPC_ERROR_CODES.UNAVAILABLE ||
      error.code === JSONRPC_ERROR_CODES.NOT_INITIALIZED
    )
  }
  if (error instanceof CanonicalClientError) {
    return (
      error.code === 'closed' ||
      error.code === 'busy' ||
      error.code === 'unconfirmed' ||
      error.code === 'catchingUp'
    )
  }
  return false
}

/**
 * Maintains one lazily attached `CanonicalWorkspaceClient` per `workspaceId` so
 * sessions within a workspace share a single canonical scope and teardown stays
 * isolated per workspace.
 */
export function createCanonicalWorkspaceClientRegistry(options: {
  readonly client: CanonicalBridgeLike
  readonly wasm: CanonicalWasmModuleLike
  readonly supportsWorkspace?: (workspaceId: string) => boolean
  readonly rebindWaitTimeoutMs?: number
}): CanonicalWorkspaceClientRegistry {
  interface WorkspaceEntry {
    readonly client: CanonicalWorkspaceClient
    ready: Promise<CanonicalWorkspaceClient>
    attached: boolean
    disposed: boolean
  }

  type RebindOutcome =
    | { readonly kind: 'rebound' }
    | { readonly kind: 'retry'; readonly reason: string }
    | { readonly kind: 'detached' }
    | { readonly kind: 'invalidated'; readonly reason: string }

  const rebindWaitTimeoutMs = options.rebindWaitTimeoutMs ?? DEFAULT_CANONICAL_REBIND_WAIT_MS
  const entries = new Map<string, WorkspaceEntry>()
  const workspaceGenerations = new Map<string, number>()
  const pendingRebinds = new Map<string, Promise<RebindOutcome>>()
  const readyWaiters = new Set<() => void>()
  let disposed = false
  let readySeq = 0
  let fenced = false
  let lastFence: BridgeFenceEvent | null = null

  const wakeReadyWaiters = (): void => {
    for (const wake of [...readyWaiters]) {
      wake()
    }
  }

  const stopFenceSub = options.client.onFenceUpdated?.((event) => {
    if (disposed) return
    fenced = true
    lastFence = event
    if (event.reason === 'account_signed_out') {
      wakeReadyWaiters()
    }
  })
  const stopReadySub = options.client.onReady?.(() => {
    if (disposed) return
    readySeq += 1
    fenced = false
    lastFence = null
    wakeReadyWaiters()
  })

  const getWorkspaceGeneration = (workspaceId: string): number =>
    workspaceGenerations.get(workspaceId) ?? 0

  const isSignedOutForWorkspace = (workspaceId: string): boolean =>
    lastFence?.reason === 'account_signed_out' && !isLocalCanonicalWorkspaceId(workspaceId)

  const waitForReadyChange = (
    workspaceId: string,
    wsGen: number,
    minReadySeq: number
  ): Promise<'ready' | 'signed_out' | 'cancelled' | 'timeout'> => {
    if (disposed || getWorkspaceGeneration(workspaceId) !== wsGen) {
      return Promise.resolve('cancelled')
    }
    if (isSignedOutForWorkspace(workspaceId)) {
      return Promise.resolve('signed_out')
    }
    if (!fenced && readySeq > minReadySeq) {
      return Promise.resolve('ready')
    }
    return new Promise((resolve) => {
      let settled = false
      const cleanup = () => {
        readyWaiters.delete(onWake)
        clearTimeout(timer)
      }
      const finish = (outcome: 'ready' | 'signed_out' | 'cancelled' | 'timeout') => {
        if (settled) return
        settled = true
        cleanup()
        resolve(outcome)
      }
      const onWake = () => {
        if (disposed || getWorkspaceGeneration(workspaceId) !== wsGen) {
          finish('cancelled')
          return
        }
        if (isSignedOutForWorkspace(workspaceId)) {
          finish('signed_out')
          return
        }
        if (!fenced && readySeq > minReadySeq) {
          finish('ready')
        }
      }
      const timer = setTimeout(() => finish('timeout'), rebindWaitTimeoutMs)
      readyWaiters.add(onWake)
    })
  }

  const attachOrReuseClient = (workspaceId: string): Promise<CanonicalWorkspaceClient> => {
    if (disposed) {
      return Promise.reject(new Error('canonical_workspace_registry_disposed'))
    }
    const existing = entries.get(workspaceId)
    if (existing) {
      if (
        !existing.disposed &&
        !existing.client.isRevoked() &&
        !existing.client.isDetached() &&
        (!existing.attached || existing.client.isAttached())
      ) {
        return existing.ready
      }
      entries.delete(workspaceId)
      if (!existing.disposed) {
        existing.disposed = true
        void existing.client.detach().catch(() => {})
      }
    }

    const canonicalClient = createCanonicalWorkspaceClient({
      bridge: options.client,
      wasm: options.wasm,
      workspaceId
    })
    const entry: WorkspaceEntry = {
      client: canonicalClient,
      ready: Promise.resolve(canonicalClient),
      attached: false,
      disposed: false
    }
    entry.ready = canonicalClient.attach().then(
      () => {
        if (
          disposed ||
          entry.disposed ||
          canonicalClient.isRevoked() ||
          canonicalClient.isDetached()
        ) {
          if (entries.get(workspaceId) === entry) {
            entries.delete(workspaceId)
          }
          if (!canonicalClient.isDetached()) {
            void canonicalClient.detach().catch(() => {})
          }
          throw new Error('canonical_workspace_client_closed')
        }
        entry.attached = true
        return canonicalClient
      },
      (error: unknown) => {
        if (entries.get(workspaceId) === entry) {
          entries.delete(workspaceId)
        }
        throw error
      }
    )
    entries.set(workspaceId, entry)
    return entry.ready
  }

  const getClient = async (workspaceId: string): Promise<CanonicalWorkspaceClient> => {
    if (disposed) {
      throw new Error('canonical_workspace_registry_disposed')
    }
    if (fenced) {
      if (isSignedOutForWorkspace(workspaceId)) {
        throw new CanonicalClientError('unauthorized', 'Account signed out')
      }
      const wsGen = getWorkspaceGeneration(workspaceId)
      const outcome = await waitForReadyChange(workspaceId, wsGen, readySeq)
      if (outcome === 'signed_out') {
        throw new CanonicalClientError('unauthorized', 'Account signed out')
      }
      if (outcome === 'cancelled') {
        throw new CanonicalClientError('closed', 'Canonical workspace client closed')
      }
      if (outcome === 'timeout') {
        throw new CanonicalClientError('closed', 'Timed out waiting for reissued bridge port')
      }
    }
    return await attachOrReuseClient(workspaceId)
  }

  const rebindWorkspaceAfterInvalidation = (workspaceId: string): Promise<RebindOutcome> => {
    const existingRebind = pendingRebinds.get(workspaceId)
    if (existingRebind) return existingRebind

    const wsGen = getWorkspaceGeneration(workspaceId)
    const isCancelled = () => disposed || getWorkspaceGeneration(workspaceId) !== wsGen

    const existingEntry = entries.get(workspaceId)
    if (existingEntry && (existingEntry.client.isRevoked() || existingEntry.client.isDetached())) {
      entries.delete(workspaceId)
      existingEntry.disposed = true
    }

    const promise = (async (): Promise<RebindOutcome> => {
      // Yield a microtask so an immediately-following `fence-updated` on the same
      // port turn updates `fenced` / `lastFence` before we decide whether to wait.
      await Promise.resolve()
      if (isCancelled()) return { kind: 'detached' }
      if (isSignedOutForWorkspace(workspaceId)) {
        return { kind: 'invalidated', reason: 'unauthorized' }
      }

      for (let attempt = 0; attempt < MAX_CANONICAL_REBIND_ATTEMPTS; attempt += 1) {
        if (isCancelled()) return { kind: 'detached' }
        if (isSignedOutForWorkspace(workspaceId)) {
          return { kind: 'invalidated', reason: 'unauthorized' }
        }
        if (fenced) {
          const waited = await waitForReadyChange(workspaceId, wsGen, readySeq)
          if (waited === 'cancelled') return { kind: 'detached' }
          if (waited === 'signed_out') {
            return { kind: 'invalidated', reason: 'unauthorized' }
          }
          if (waited === 'timeout') {
            return { kind: 'retry', reason: 'scope_rebind_timeout' }
          }
        }

        const readySeqBeforeAttempt = readySeq
        try {
          const wsClient = await attachOrReuseClient(workspaceId)
          if (isCancelled()) return { kind: 'detached' }
          if (wsClient.isAttached() && !wsClient.isRevoked() && !wsClient.isDetached()) {
            return { kind: 'rebound' }
          }
        } catch (error) {
          if (isCancelled()) return { kind: 'detached' }
          if (isSignedOutForWorkspace(workspaceId)) {
            return { kind: 'invalidated', reason: 'unauthorized' }
          }
          if (isConfirmedUnauthorizedAttachError(error)) {
            return {
              kind: 'invalidated',
              reason: error instanceof Error ? error.message : 'unauthorized'
            }
          }
          if (isTransientRebindAttachError(error)) {
            if (attempt + 1 >= MAX_CANONICAL_REBIND_ATTEMPTS) {
              return {
                kind: 'retry',
                reason: error instanceof Error ? error.message : 'scope_rebind_retry'
              }
            }
            if (readySeq === readySeqBeforeAttempt) {
              const waited = await waitForReadyChange(workspaceId, wsGen, readySeqBeforeAttempt)
              if (waited === 'cancelled') return { kind: 'detached' }
              if (waited === 'signed_out') {
                return { kind: 'invalidated', reason: 'unauthorized' }
              }
              if (waited === 'timeout') {
                return { kind: 'retry', reason: 'scope_rebind_timeout' }
              }
            }
            continue
          }
          return {
            kind: 'retry',
            reason: error instanceof Error ? error.message : 'scope_rebind_retry'
          }
        }
      }
      return { kind: 'retry', reason: 'scope_rebind_retry' }
    })().finally(() => {
      if (pendingRebinds.get(workspaceId) === promise) {
        pendingRebinds.delete(workspaceId)
      }
    })

    pendingRebinds.set(workspaceId, promise)
    return promise
  }

  const wrapWatch = async <
    THandle extends { close(): void | Promise<void> },
    TEvent extends { readonly kind: string }
  >(
    workspaceId: string,
    openWatch: (
      wsClient: CanonicalWorkspaceClient,
      wrappedOnEvent: (event: TEvent) => void
    ) => Promise<THandle>,
    onEvent: (event: TEvent) => void
  ): Promise<THandle> => {
    const wsClient = await getClient(workspaceId)
    let callerClosed = false
    const handle = await openWatch(wsClient, (event) => {
      if (callerClosed || disposed) return
      if (event.kind !== 'invalidated') {
        onEvent(event)
        return
      }
      const inv = event as unknown as {
        readonly kind: 'invalidated'
        readonly scopeId?: number
        readonly reason?: string
      }
      void rebindWorkspaceAfterInvalidation(workspaceId).then((outcome) => {
        if (callerClosed || disposed) return
        if (outcome.kind === 'rebound') {
          onEvent({ kind: 'closed', reason: 'scope_rebound' } as unknown as TEvent)
        } else if (outcome.kind === 'retry') {
          onEvent({ kind: 'closed', reason: outcome.reason } as unknown as TEvent)
        } else if (outcome.kind === 'detached') {
          onEvent({ kind: 'closed', reason: 'detached' } as unknown as TEvent)
        } else {
          onEvent({
            kind: 'invalidated',
            ...(inv.scopeId !== undefined ? { scopeId: inv.scopeId } : {}),
            reason: outcome.reason
          } as unknown as TEvent)
        }
      })
    })
    return {
      ...handle,
      close() {
        callerClosed = true
        return handle.close()
      }
    }
  }

  const forgetWorkspace = (workspaceId: string): void => {
    workspaceGenerations.set(workspaceId, getWorkspaceGeneration(workspaceId) + 1)
    pendingRebinds.delete(workspaceId)
    wakeReadyWaiters()
    const entry = entries.get(workspaceId)
    if (!entry) return
    entries.delete(workspaceId)
    entry.disposed = true
    void entry.client.detach().catch(() => {})
  }

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    stopFenceSub?.()
    stopReadySub?.()
    pendingRebinds.clear()
    wakeReadyWaiters()
    const active = [...entries.values()]
    entries.clear()
    for (const entry of active) {
      entry.disposed = true
      void entry.client.detach().catch(() => {})
    }
  }

  const createHistoryTransport = (
    workspaceId: string,
    sessionId: string
  ): CanonicalHistoryTransport => ({
    async watchHistory(params, onEvent) {
      assertCanonicalWorkspaceMatch(params.workspaceId, workspaceId)
      return await wrapWatch(
        workspaceId,
        (wsClient, wrappedOnEvent) =>
          wsClient.createHistoryTransport(sessionId).watchHistory(params, wrappedOnEvent),
        onEvent
      )
    },
    async readHistoryPage(params) {
      assertCanonicalWorkspaceMatch(params.workspaceId, workspaceId)
      const wsClient = await getClient(workspaceId)
      return await wsClient.createHistoryTransport(sessionId).readHistoryPage(params)
    },
    async readRange(params) {
      assertCanonicalWorkspaceMatch(params.workspaceId, workspaceId)
      const wsClient = await getClient(workspaceId)
      return await wsClient.createHistoryTransport(sessionId).readRange(params)
    },
    async readTurnOrder(params) {
      assertCanonicalWorkspaceMatch(params.workspaceId, workspaceId)
      const wsClient = await getClient(workspaceId)
      return await wsClient.createHistoryTransport(sessionId).readTurnOrder(params)
    },
    async readSessionFacts(params) {
      assertCanonicalWorkspaceMatch(params.workspaceId, workspaceId)
      const wsClient = await getClient(workspaceId)
      return await wsClient.createHistoryTransport(sessionId).readSessionFacts(params)
    },
    async upsertTurn(params) {
      assertCanonicalWorkspaceMatch(params.workspaceId, workspaceId)
      const wsClient = await getClient(workspaceId)
      const transport = wsClient.createHistoryTransport(sessionId)
      if (!transport.upsertTurn) {
        throw new Error('Canonical history transport does not support upsertTurn')
      }
      return await transport.upsertTurn(params)
    }
  })

  const createInputTransport = (workspaceId: string): CanonicalWorkspaceInputTransport => {
    const isLocalWorkspace = isLocalCanonicalWorkspaceId(workspaceId)
    const requireTarget = async (
      sessionId: string,
      signal?: AbortSignal,
      explicitMachineId?: string
    ) => {
      const wsClient = await getClient(workspaceId)
      const attachMachineId = wsClient.getAttachInfo()?.machineId
      if (!attachMachineId) {
        throw new CanonicalClientError('closed', 'Canonical workspace client is not attached')
      }
      let machineId = attachMachineId
      if (!isLocalWorkspace) {
        const explicit = explicitMachineId?.trim()
        if (explicit) {
          machineId = explicit
        } else {
          const meta = await wsClient
            .createWorkspaceDataTransport()
            .readSessionMeta(sessionId, signal)
          const remoteMachineId = meta?.machineId?.trim()
          if (!remoteMachineId) {
            throw new CanonicalClientError('unauthorized', 'Target session metadata is unavailable')
          }
          machineId = remoteMachineId
        }
      }
      return {
        wsClient,
        target: {
          workspaceId,
          sessionId,
          machineId
        }
      }
    }

    return {
      cloudDirectOnly: !isLocalWorkspace,
      async submit(params, signal) {
        const { wsClient, target } = await requireTarget(params.sessionId, signal, params.machineId)
        let modePart: CanonicalSendMode
        if (params.mode === 'steer' || params.mode === 'interruptAndSend') {
          if (!params.expectedTurnId) {
            throw new CanonicalClientError(
              'invalidRequest',
              `expectedTurnId is required for ${params.mode}`
            )
          }
          modePart = { mode: params.mode, expectedTurnId: params.expectedTurnId }
        } else {
          modePart = { mode: params.mode }
        }
        return await wsClient.submit(
          {
            target,
            inputId: params.inputId,
            text: params.text,
            ...(params.prompt !== undefined ? { prompt: params.prompt } : {}),
            ...(params.attachments?.length ? { attachments: params.attachments } : {}),
            ...(params.quotes?.length ? { quotes: params.quotes } : {}),
            ...(params.runConfig !== undefined ? { runConfig: params.runConfig } : {}),
            ...(params.createSession !== undefined ? { createSession: params.createSession } : {}),
            ...modePart
          },
          signal ? { signal } : undefined
        )
      },
      async lookupReceipt(sessionId, inputId, signal) {
        const { wsClient, target } = await requireTarget(sessionId, signal)
        return await wsClient.lookupReceipt({ target, inputId }, signal ? { signal } : undefined)
      },
      async stopTurn(sessionId, expectedTurnId, signal) {
        const { wsClient, target } = await requireTarget(sessionId, signal)
        return await wsClient.stopTurn({ target, expectedTurnId }, signal ? { signal } : undefined)
      },
      async stageAttachments(params, signal) {
        const wsClient = await getClient(workspaceId)
        await wsClient.stageAttachments(params, signal ? { signal } : undefined)
      },
      async cancelAttachmentStaging(sessionId, inputId) {
        const wsClient = await getClient(workspaceId)
        return await wsClient.cancelAttachmentStaging(sessionId, inputId)
      },
      async retryInput(params, signal) {
        const { wsClient, target } = await requireTarget(params.sessionId, signal)
        return await wsClient.retryInput(
          {
            target,
            inputId: params.inputId,
            ...(params.requestId !== undefined ? { requestId: params.requestId } : {})
          },
          signal ? { signal } : undefined
        )
      },
      async abandonInput(params, signal) {
        const { wsClient, target } = await requireTarget(params.sessionId, signal)
        return await wsClient.abandonInput(
          {
            target,
            inputId: params.inputId,
            acknowledgeRemoteMayRun: params.acknowledgeRemoteMayRun
          },
          signal ? { signal } : undefined
        )
      },
      async moveQueuedItem(params, signal) {
        const { wsClient, target } = await requireTarget(params.sessionId, signal)
        return await wsClient.moveQueuedItem(
          {
            target,
            queueItemId: params.queueItemId,
            inputId: params.inputId,
            ...(params.beforeQueueItemId !== undefined
              ? { beforeQueueItemId: params.beforeQueueItemId }
              : {})
          },
          signal ? { signal } : undefined
        )
      },
      async editQueuedItem(params, signal) {
        const { wsClient, target } = await requireTarget(params.sessionId, signal)
        const { sessionId: _sessionId, ...rest } = params
        return await wsClient.editQueuedItem({ target, ...rest }, signal ? { signal } : undefined)
      },
      async promoteQueuedItem(params, signal) {
        const { wsClient, target } = await requireTarget(params.sessionId, signal)
        return await wsClient.promoteQueuedItem(
          {
            target,
            queueItemId: params.queueItemId,
            inputId: params.inputId,
            ...(params.interruptExpectedTurnId !== undefined
              ? { interruptExpectedTurnId: params.interruptExpectedTurnId }
              : {})
          },
          signal ? { signal } : undefined
        )
      },
      async withdrawQueuedItem(params, signal) {
        const { wsClient, target } = await requireTarget(params.sessionId, signal)
        return await wsClient.withdrawQueuedItem(
          {
            target,
            queueItemId: params.queueItemId,
            inputId: params.inputId
          },
          signal ? { signal } : undefined
        )
      },
      async respondInteraction(params, signal) {
        const { wsClient, target } = await requireTarget(params.sessionId, signal)
        return await wsClient.respondInteraction(
          {
            target,
            requestId: params.requestId,
            bindingToken: params.bindingToken,
            answer: params.answer,
            ...(params.notes !== undefined ? { notes: params.notes } : {}),
            ...(params.meta !== undefined ? { meta: params.meta } : {})
          },
          signal ? { signal } : undefined
        )
      },
      async holdInteraction(params, signal) {
        const { wsClient, target } = await requireTarget(params.sessionId, signal)
        return await wsClient.holdInteraction(
          {
            target,
            requestId: params.requestId,
            bindingToken: params.bindingToken
          },
          signal ? { signal } : undefined
        )
      },
      async saveDraft(params, signal) {
        const { wsClient, target } = await requireTarget(params.sessionId, signal)
        return await wsClient.saveDraft(
          {
            target,
            draftId: params.draftId,
            ...(params.expectedVersion !== undefined
              ? { expectedVersion: params.expectedVersion }
              : {}),
            text: params.text,
            ...(params.quotes !== undefined ? { quotes: params.quotes } : {}),
            ...(params.attachments !== undefined ? { attachments: params.attachments } : {}),
            ...(params.runConfig !== undefined ? { runConfig: params.runConfig } : {})
          },
          signal ? { signal } : undefined
        )
      },
      async clearDraft(params, signal) {
        const { wsClient, target } = await requireTarget(params.sessionId, signal)
        return await wsClient.clearDraft(
          {
            target,
            draftId: params.draftId,
            ...(params.expectedVersion !== undefined
              ? { expectedVersion: params.expectedVersion }
              : {})
          },
          signal ? { signal } : undefined
        )
      }
    }
  }

  const createNavigationTransport = (workspaceId: string): CanonicalNavigationTransport => ({
    async watchGroups(params, onEvent) {
      return await wrapWatch(
        workspaceId,
        (wsClient, wrappedOnEvent) =>
          wsClient.createNavigationTransport().watchGroups(params, wrappedOnEvent),
        onEvent
      )
    },
    async watchRoots(params, onEvent) {
      return await wrapWatch(
        workspaceId,
        (wsClient, wrappedOnEvent) =>
          wsClient.createNavigationTransport().watchRoots(params, wrappedOnEvent),
        onEvent
      )
    },
    async watchChildren(params, onEvent) {
      return await wrapWatch(
        workspaceId,
        (wsClient, wrappedOnEvent) =>
          wsClient.createNavigationTransport().watchChildren(params, wrappedOnEvent),
        onEvent
      )
    },
    async readMoreGroups(params) {
      const wsClient = await getClient(workspaceId)
      return await wsClient.createNavigationTransport().readMoreGroups(params)
    },
    async readMoreRoots(params) {
      const wsClient = await getClient(workspaceId)
      return await wsClient.createNavigationTransport().readMoreRoots(params)
    },
    async readMoreChildren(params) {
      const wsClient = await getClient(workspaceId)
      return await wsClient.createNavigationTransport().readMoreChildren(params)
    },
    async locate(params) {
      const wsClient = await getClient(workspaceId)
      return await wsClient.createNavigationTransport().locate(params)
    },
    async moveSession(sessionId, to, beforeId) {
      const wsClient = await getClient(workspaceId)
      return await wsClient.createNavigationTransport().moveSession(sessionId, to, beforeId)
    },
    async moveSection(sectionId, beforeId) {
      const wsClient = await getClient(workspaceId)
      return await wsClient.createNavigationTransport().moveSection(sectionId, beforeId)
    }
  })

  const createWorkspaceDataTransport = (workspaceId: string): CanonicalWorkspaceDataTransport => ({
    async readRuntimeState(signal) {
      const wsClient = await getClient(workspaceId)
      return await wsClient.createWorkspaceDataTransport().readRuntimeState(signal)
    },
    async watchWorkspaceCatalog(onEvent) {
      return await wrapWatch(
        workspaceId,
        (wsClient, wrappedOnEvent) =>
          wsClient.createWorkspaceDataTransport().watchWorkspaceCatalog(wrappedOnEvent),
        onEvent
      )
    },
    async watchMachineFlock(machineId, families, onEvent) {
      return await wrapWatch(
        workspaceId,
        (wsClient, wrappedOnEvent) =>
          wsClient
            .createWorkspaceDataTransport()
            .watchMachineFlock(machineId, families, wrappedOnEvent),
        onEvent
      )
    },
    async watchSchedules(onEvent) {
      return await wrapWatch(
        workspaceId,
        (wsClient, wrappedOnEvent) =>
          wsClient.createWorkspaceDataTransport().watchSchedules(wrappedOnEvent),
        onEvent
      )
    },
    async watchBots(onEvent) {
      return await wrapWatch(
        workspaceId,
        (wsClient, wrappedOnEvent) =>
          wsClient.createWorkspaceDataTransport().watchBots(wrappedOnEvent),
        onEvent
      )
    },
    async watchInteractions(sessionId, onEvent) {
      return await wrapWatch(
        workspaceId,
        (wsClient, wrappedOnEvent) =>
          wsClient.createWorkspaceDataTransport().watchInteractions(sessionId, wrappedOnEvent),
        onEvent
      )
    },
    async readSessionMeta(sessionId, signal) {
      const wsClient = await getClient(workspaceId)
      return await wsClient.createWorkspaceDataTransport().readSessionMeta(sessionId, signal)
    }
  })

  const createWorkspaceCommandTransport = (
    workspaceId: string
  ): CanonicalWorkspaceCommandTransport => ({
    async createSession(params, signal) {
      const wsClient = await getClient(workspaceId)
      return await wsClient.createWorkspaceCommandTransport().createSession(params, signal)
    },
    async renameSession(params, signal) {
      const wsClient = await getClient(workspaceId)
      return await wsClient.createWorkspaceCommandTransport().renameSession(params, signal)
    },
    async setSessionArchived(params, signal) {
      const wsClient = await getClient(workspaceId)
      return await wsClient.createWorkspaceCommandTransport().setSessionArchived(params, signal)
    },
    async setSessionPinned(params, signal) {
      const wsClient = await getClient(workspaceId)
      return await wsClient.createWorkspaceCommandTransport().setSessionPinned(params, signal)
    },
    async deleteSession(params, signal) {
      const wsClient = await getClient(workspaceId)
      return await wsClient.createWorkspaceCommandTransport().deleteSession(params, signal)
    },
    async batchSessions(params, signal) {
      const wsClient = await getClient(workspaceId)
      return await wsClient.createWorkspaceCommandTransport().batchSessions(params, signal)
    },
    async createSessionTab(params, signal) {
      const wsClient = await getClient(workspaceId)
      return await wsClient.createWorkspaceCommandTransport().createSessionTab(params, signal)
    },
    async createChildSession(params, signal) {
      const wsClient = await getClient(workspaceId)
      return await wsClient.createWorkspaceCommandTransport().createChildSession(params, signal)
    },
    async changeSettings(params, signal) {
      const wsClient = await getClient(workspaceId)
      return await wsClient.createWorkspaceCommandTransport().changeSettings(params, signal)
    },
    async saveSchedule(params, signal) {
      const wsClient = await getClient(workspaceId)
      return await wsClient.createWorkspaceCommandTransport().saveSchedule(params, signal)
    },
    async runSchedule(params, signal) {
      const wsClient = await getClient(workspaceId)
      return await wsClient.createWorkspaceCommandTransport().runSchedule(params, signal)
    },
    async configureAutomation(params, signal) {
      const wsClient = await getClient(workspaceId)
      return await wsClient.createWorkspaceCommandTransport().configureAutomation(params, signal)
    },
    async cancelAutomation(params, signal) {
      const wsClient = await getClient(workspaceId)
      return await wsClient.createWorkspaceCommandTransport().cancelAutomation(params, signal)
    },
    async installProvider(params, signal) {
      const wsClient = await getClient(workspaceId)
      return await wsClient.createWorkspaceCommandTransport().installProvider(params, signal)
    },
    async probeProvider(params, signal) {
      const wsClient = await getClient(workspaceId)
      return await wsClient.createWorkspaceCommandTransport().probeProvider(params, signal)
    },
    async authenticateProvider(params, signal) {
      const wsClient = await getClient(workspaceId)
      return await wsClient.createWorkspaceCommandTransport().authenticateProvider(params, signal)
    },
    async createCatalogEntity(params, signal) {
      const wsClient = await getClient(workspaceId)
      return await wsClient.createWorkspaceCommandTransport().createCatalogEntity(params, signal)
    },
    async updateCatalogEntity(params, signal) {
      const wsClient = await getClient(workspaceId)
      return await wsClient.createWorkspaceCommandTransport().updateCatalogEntity(params, signal)
    },
    async deleteCatalogEntity(params, signal) {
      const wsClient = await getClient(workspaceId)
      return await wsClient.createWorkspaceCommandTransport().deleteCatalogEntity(params, signal)
    },
    async addProject(params, signal) {
      const wsClient = await getClient(workspaceId)
      return await wsClient.createWorkspaceCommandTransport().addProject(params, signal)
    },
    async removeProject(params, signal) {
      const wsClient = await getClient(workspaceId)
      return await wsClient.createWorkspaceCommandTransport().removeProject(params, signal)
    },
    async archiveProject(params, signal) {
      const wsClient = await getClient(workspaceId)
      return await wsClient.createWorkspaceCommandTransport().archiveProject(params, signal)
    },
    async enableProject(params, signal) {
      const wsClient = await getClient(workspaceId)
      return await wsClient.createWorkspaceCommandTransport().enableProject(params, signal)
    },
    async stopProject(params, signal) {
      const wsClient = await getClient(workspaceId)
      return await wsClient.createWorkspaceCommandTransport().stopProject(params, signal)
    },
    async renameAgent(params, signal) {
      const wsClient = await getClient(workspaceId)
      return await wsClient.createWorkspaceCommandTransport().renameAgent(params, signal)
    },
    async deleteAgent(params, signal) {
      const wsClient = await getClient(workspaceId)
      return await wsClient.createWorkspaceCommandTransport().deleteAgent(params, signal)
    },
    async selectSessionModel(params, signal) {
      const wsClient = await getClient(workspaceId)
      return await wsClient.createWorkspaceCommandTransport().selectSessionModel(params, signal)
    }
  })

  const supportsWorkspace = options.supportsWorkspace ?? (() => true)
  const canUseWorkspace = (workspaceId: string): boolean =>
    !disposed && supportsWorkspace(workspaceId)

  const provider: CanonicalWorkspaceTransportProvider = {
    createHistoryTransport: (workspaceId, sessionId) =>
      canUseWorkspace(workspaceId) ? createHistoryTransport(workspaceId, sessionId) : null,
    createInputTransport: (workspaceId) =>
      canUseWorkspace(workspaceId) ? createInputTransport(workspaceId) : null,
    createNavigationTransport: (workspaceId) =>
      canUseWorkspace(workspaceId) ? createNavigationTransport(workspaceId) : null,
    createWorkspaceDataTransport: (workspaceId) =>
      canUseWorkspace(workspaceId) ? createWorkspaceDataTransport(workspaceId) : null,
    createWorkspaceCommandTransport: (workspaceId) =>
      canUseWorkspace(workspaceId) ? createWorkspaceCommandTransport(workspaceId) : null,
    disposeWorkspace: (workspaceId) => forgetWorkspace(workspaceId)
  }

  return {
    getClient,
    createHistoryTransport,
    createInputTransport,
    createNavigationTransport,
    createWorkspaceDataTransport,
    createWorkspaceCommandTransport,
    forgetWorkspace,
    dispose,
    provider
  }
}

/**
 * What the page reaches through `window.ipc` in Rust mode: workspace data and encryption go
 * straight to `lody-app-server`; what only the desktop shell can do stays on Electron Main.
 */
export function createAppServerIpcRouter(options: {
  readonly client: AppServerBridgeClient
  readonly fallbackIpc: RendererIpcFallback
  readonly canonicalWasm?: CanonicalWasmModuleLike
  readonly enableCanonicalHistory?: boolean
  readonly canonicalRegistry?: CanonicalWorkspaceClientRegistry | null
}): RendererIpcFallback {
  const canonicalRegistry =
    options.canonicalRegistry !== undefined
      ? options.canonicalRegistry
      : options.canonicalWasm && options.enableCanonicalHistory !== false
        ? createCanonicalWorkspaceClientRegistry({
            client: options.client,
            wasm: options.canonicalWasm
          })
        : null
  /** Active E2EE reader leases per workspace, keyed by `readerOwner`, to reopen on reconnect. */
  const openedE2ee = new Map<string, Map<string, Record<string, unknown>>>()
  const e2eeAccessLostListeners = new Set<(payload: unknown) => void>()
  const e2eeSealingHeldListeners = new Set<(payload: unknown) => void>()
  const e2eeRecoveryProgressListeners = new Set<(payload: unknown) => void>()
  let stopE2eeEventSubscription: (() => void) | null = null

  const ensureE2eeEventBridge = (): void => {
    if (stopE2eeEventSubscription) return
    stopE2eeEventSubscription = options.client.onNotification((event) => {
      const translated = translateE2eePushNotification(event)
      if (!translated) return
      const listeners =
        translated.channel === E2EE_ACCESS_LOST_CHANNEL
          ? e2eeAccessLostListeners
          : e2eeSealingHeldListeners
      for (const listener of [...listeners]) {
        listener(translated.payload)
      }
    })
  }

  const releaseE2eeEventBridgeIfUnused = (): void => {
    if (e2eeAccessLostListeners.size === 0 && e2eeSealingHeldListeners.size === 0) {
      stopE2eeEventSubscription?.()
      stopE2eeEventSubscription = null
    }
  }

  const executeCommand = async <TResult = unknown>(
    command: AppServerClientCommand,
    timeoutMs?: number
  ): Promise<TResult> => {
    if (!options.client.isConnected) {
      throw new Error('app_server_doc_bridge_inactive')
    }
    return await options.client.request<TResult>(METHOD_CLIENT_EXECUTE, { command }, timeoutMs)
  }

  const executeE2ee = async <TResult = unknown>(
    action: string,
    workspaceId: string,
    payload: unknown,
    timeoutMs?: number
  ): Promise<TResult> => {
    try {
      const res = await executeCommand<{ reply?: { data?: TResult } }>(
        {
          domain: 'e2ee',
          action,
          workspace_id: workspaceId,
          payload
        },
        timeoutMs
      )
      return res?.reply?.data as TResult
    } catch (error) {
      throw normalizeAppServerE2eeError(error)
    }
  }

  const workspace = createAppServerWorkspace({
    client: options.client,
    beforeReopen: async (workspaceId) => {
      const leases = openedE2ee.get(workspaceId)
      if (!leases || leases.size === 0) return
      for (const [leaseKey, input] of [...leases.entries()]) {
        if (openedE2ee.get(workspaceId)?.get(leaseKey) !== input) {
          continue
        }
        const reopened = await executeE2ee<{ readerOwner?: unknown } | undefined>(
          'desktop_open',
          workspaceId,
          input
        )
        if (openedE2ee.get(workspaceId)?.get(leaseKey) !== input) {
          const reopenedOwner =
            typeof reopened?.readerOwner === 'string'
              ? reopened.readerOwner
              : typeof input.readerOwner === 'string'
                ? input.readerOwner
                : undefined
          const expectedAccountId =
            typeof input.expectedAccountId === 'string' ? input.expectedAccountId : undefined
          void executeE2ee('desktop_close', workspaceId, {
            ...(expectedAccountId !== undefined ? { expectedAccountId } : {}),
            ...(reopenedOwner !== undefined ? { readerOwner: reopenedOwner } : {})
          }).catch(() => {})
        }
      }
    }
  })

  const terminalAndFiles = createAppServerTerminalAndFilesBridge({
    client: options.client,
    whenConnected: workspace.whenConnected
  })

  const forgetWorkspace = (workspaceId: string): void => {
    workspace.forgetWorkspace(workspaceId)
    canonicalRegistry?.forgetWorkspace(workspaceId)
  }

  const routeContext: E2eeRouteContext = {
    execute: executeE2ee,
    fallbackIpc: options.fallbackIpc,
    openedE2ee,
    forgetWorkspace,
    emitRecoveryProgress: (payload) => {
      for (const listener of [...e2eeRecoveryProgressListeners]) {
        listener(payload)
      }
    }
  }

  return {
    // Private chats need the Rust host, which this router always talks to.
    privateSessions: true,
    // desktop_remove_member publishes the next epoch only for the owner.
    ownerRemovalRotatesKey: true,
    nativeWorkspaceMeta: true,
    appServerStreams: true,
    async invoke(channel: string, ...args: unknown[]): Promise<unknown> {
      if (channel.startsWith(WORKSPACE_CHANNEL_PREFIX)) {
        return await workspace.invoke(channel, args[0])
      }
      const terminalOrFiles = terminalAndFiles.handleInvoke(channel, args)
      if (terminalOrFiles) return await terminalOrFiles

      const route = channel.startsWith('e2ee.')
        ? E2EE_METHOD_ROUTES[channel.slice('e2ee.'.length)]
        : undefined
      if (!route) {
        // `e2ee.account` and everything only the desktop shell can do.
        return await options.fallbackIpc.invoke(channel, ...args)
      }
      if (channel === 'e2ee.close') {
        const workspaceId = extractWorkspaceIdArg(args[0])
        if (!workspaceId) throw new Error('e2ee_invalid-input')
        const readerOwner = typeof args[2] === 'string' ? args[2] : undefined
        const leases = openedE2ee.get(workspaceId)
        if (leases) {
          if (readerOwner !== undefined) {
            leases.delete(readerOwner)
          } else {
            leases.clear()
          }
          if (leases.size === 0) {
            openedE2ee.delete(workspaceId)
            forgetWorkspace(workspaceId)
          }
        } else {
          forgetWorkspace(workspaceId)
        }
      }
      await workspace.whenConnected()
      return await route(args, routeContext)
    },
    on: (channel, listener) => {
      if (channel.startsWith(WORKSPACE_CHANNEL_PREFIX)) return workspace.on(channel, listener)
      const stopTerminal = terminalAndFiles.handleOn(channel, listener)
      if (stopTerminal) return stopTerminal
      if (channel === E2EE_RECOVERY_PROGRESS_CHANNEL) {
        e2eeRecoveryProgressListeners.add(listener)
        return () => {
          e2eeRecoveryProgressListeners.delete(listener)
        }
      }
      if (channel === E2EE_ACCESS_LOST_CHANNEL || channel === E2EE_SEALING_HELD_CHANNEL) {
        const targetSet =
          channel === E2EE_ACCESS_LOST_CHANNEL ? e2eeAccessLostListeners : e2eeSealingHeldListeners
        targetSet.add(listener)
        ensureE2eeEventBridge()
        return () => {
          targetSet.delete(listener)
          releaseE2eeEventBridgeIfUnused()
        }
      }
      return options.fallbackIpc.on(channel, listener)
    },
    send: (channel, payload) => {
      if (terminalAndFiles.handleSend(channel, payload)) return
      options.fallbackIpc.send(channel, payload)
    },
    ...(options.fallbackIpc.acquireBridgePort
      ? { acquireBridgePort: (nonce: string) => options.fallbackIpc.acquireBridgePort!(nonce) }
      : {}),
    ...(options.fallbackIpc.subscribeBridgePortReissue
      ? {
          subscribeBridgePortReissue: () => options.fallbackIpc.subscribeBridgePortReissue!()
        }
      : {})
  }
}

export interface RendererAppServerSession {
  readonly client: AppServerBridgeClient
  readonly router: RendererIpcFallback
  readonly canonicalProvider: CanonicalWorkspaceTransportProvider | null
  readonly canonicalCloudTransport: CanonicalCloudTransport
  readonly canonicalDocTransport: CanonicalDocTransport
  dispose(): void
}

export interface InitRendererAppServerBridgeOptions {
  readonly canonicalWasm?: CanonicalWasmModuleLike
  readonly loadCanonicalWasm?: (options?: {
    readonly required?: boolean
  }) => Promise<CanonicalWasmModuleLike | null>
  readonly enableCanonicalHistory?: boolean
  readonly requireCanonicalWasm?: boolean
  readonly supportsWorkspace?: (workspaceId: string) => boolean
}

let activeRendererBridge: RendererAppServerSession | null = null

export function getRendererAppServerBridge(): RendererAppServerSession | null {
  return activeRendererBridge
}

/**
 * Connects `AppServerBridgeClient` via `window.ipc.acquireBridgePort` only when
 * Main reports the D4-A cutover switch is active. When disabled (default
 * Stable), performs zero work and leaves existing IPC untouched.
 */
export async function initRendererAppServerBridge(
  ipc: RendererIpcFallback | undefined = typeof window !== 'undefined'
    ? (window.ipc as RendererIpcFallback | undefined)
    : undefined,
  options?: InitRendererAppServerBridgeOptions
): Promise<RendererAppServerSession | null> {
  if (activeRendererBridge) return activeRendererBridge
  if (!ipc || typeof ipc.acquireBridgePort !== 'function') return null

  // Main decides once per launch, so the answer holds for the life of this page.
  const cutover = (await ipc.invoke('app.getAppServerCutoverSwitch').catch(() => null)) as {
    enabled?: unknown
    localCanonicalEnabled?: unknown
    cloudCanonicalEnabled?: unknown
  } | null
  if (cutover?.enabled !== true) return null
  const localCanonicalEnabled = cutover.localCanonicalEnabled !== false
  const cloudCanonicalEnabled = cutover.cloudCanonicalEnabled === true

  const client = new AppServerBridgeClient()

  const requireCanonicalWasm =
    options?.requireCanonicalWasm === true && options?.enableCanonicalHistory !== false
  let canonicalWasm: CanonicalWasmModuleLike | null = null
  if (options?.enableCanonicalHistory !== false) {
    if (options?.canonicalWasm) {
      canonicalWasm = options.canonicalWasm
    } else if (options?.loadCanonicalWasm) {
      if (requireCanonicalWasm) {
        try {
          canonicalWasm = await options.loadCanonicalWasm({ required: true })
        } catch (error) {
          client.close('canonical_wasm_load_failed')
          throw error
        }
      } else {
        canonicalWasm = await options.loadCanonicalWasm({ required: false }).catch((error) => {
          console.error('[Lody] Canonical Wasm loader failed; canonical transport disabled', error)
          return null
        })
      }
    }
    if (requireCanonicalWasm && !canonicalWasm) {
      client.close('canonical_wasm_bundle_missing')
      throw new Error('canonical_wasm_bundle_missing')
    }
  }

  // Rust mode never falls back to the page's own stores: they are a different copy of the data.
  // Until the app server answers, calls wait for the connection.
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  const connect = async (): Promise<void> => {
    let backoffMs = 25
    let immediateScopeRetries = 0
    while (!client.isClosed) {
      try {
        return await client.connect((nonce) => ipc.acquireBridgePort!(nonce))
      } catch (error) {
        if (client.isClosed) return
        const isScopeChanged =
          error instanceof BridgePortAcquireRejectedError &&
          error.reason === 'scope_changed_while_waiting'
        if (isScopeChanged && immediateScopeRetries === 0) {
          immediateScopeRetries += 1
          console.debug(
            '[Lody] Bridge scope changed during port acquire; re-acquiring with latest scope'
          )
          continue
        }
        if (isScopeChanged) {
          console.debug(
            '[Lody] Bridge scope changed again during port acquire; retrying with backoff',
            error
          )
        } else {
          console.warn('[Lody] Rust engine is not reachable yet, trying again', error)
        }
        await new Promise<void>((resolve) => {
          retryTimer = setTimeout(() => {
            retryTimer = null
            resolve()
          }, backoffMs)
          ;(retryTimer as { unref?: () => void } | null)?.unref?.()
        })
        backoffMs = Math.min(backoffMs * 2, 1000)
      }
    }
  }
  void connect()
  const stopReissue = client.enablePortReissue(ipc.subscribeBridgePortReissue)

  const defaultSupportsWorkspace = (workspaceId: string): boolean =>
    isLocalCanonicalWorkspaceId(workspaceId) ? localCanonicalEnabled : cloudCanonicalEnabled
  const canonicalRegistry =
    canonicalWasm && options?.enableCanonicalHistory !== false
      ? createCanonicalWorkspaceClientRegistry({
          client,
          wasm: canonicalWasm,
          supportsWorkspace: options?.supportsWorkspace ?? defaultSupportsWorkspace
        })
      : null

  const router = createAppServerIpcRouter({
    client,
    fallbackIpc: ipc,
    canonicalRegistry
  })

  let disposed = false
  const canonicalCloudTransport = createCanonicalCloudTransport({
    bridge: client,
    isDisposed: () => disposed
  })
  const canonicalDocTransport = createCanonicalDocTransport({
    bridge: client,
    isDisposed: () => disposed
  })

  const session: RendererAppServerSession = {
    client,
    router,
    canonicalProvider: canonicalRegistry?.provider ?? null,
    canonicalCloudTransport,
    canonicalDocTransport,
    dispose: () => {
      disposed = true
      if (retryTimer !== null) {
        clearTimeout(retryTimer)
        retryTimer = null
      }
      canonicalRegistry?.dispose()
      stopReissue()
      if (activeRendererBridge === session) {
        activeRendererBridge = null
      }
      client.close('renderer_disposed')
    }
  }
  activeRendererBridge = session
  return session
}
