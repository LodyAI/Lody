export const IPC_INVOKE_SERVICE_GROUPS = [
  'app',
  'auth',
  'cli',
  'e2ee',
  'image',
  'localPlatform',
  'localProjects',
  'localWorkspaces',
  'loro',
  'machineRpc',
  'nativeWorkspaceMeta',
  'notifications',
  'publicBrowser',
  'sessionControl',
  'storageGuard',
  'syncLogs',
  'terminal',
  'updater',
  'workspaceBundle'
] as const

const INVOKE_SERVICE_GROUP_VALUES = new Set<string>(IPC_INVOKE_SERVICE_GROUPS)
const IPC_INVOKE_CHANNEL_PATTERN = /^([A-Za-z][A-Za-z0-9]*)\.([A-Za-z][A-Za-z0-9]*)$/u

export function isIpcInvokeChannel(channel: string): boolean {
  const match = IPC_INVOKE_CHANNEL_PATTERN.exec(channel)
  const group = match?.[1]
  if (group === 'e2ee')
    return new Set([
      'account',
      'createMemberInvitation',
      'pendingMemberJoin',
      'cancelPendingMemberJoin',
      'prepareMemberJoin',
      'memberJoinRequests',
      'approveMemberJoin',
      'memberKeyDeliveries',
      'retryMemberKeyDelivery',
      'rejectMemberJoin',
      'revokeMemberInvitation',
      'claimMemberJoin',
      'personalPairingOffer',
      'pendingPersonalJoin',
      'preparePersonalJoin',
      'inspectPersonalJoin',
      'approvePersonalJoin',
      'claimPersonalJoin',
      'cancelPersonalJoin',
      'requestAccountPairing',
      'accountPairingRequest',
      'cancelAccountPairing',
      'accountPairingCode',
      'inspectAccountPairing',
      'approveAccountPairing',
      'declineAccountPairing',

      'prepareLocalAgent',
      'admitLocalAgent',
      'beginRemoteMachinePairing',
      'inspectRemoteMachinePairing',
      'approveRemoteMachinePairing',
      'cancelRemoteMachinePairing',
      'seal',
      'openContent',
      'prepareFeatureRpc',
      'acceptFeatureRpcResponse',
      'signForkClaimResolution',
      'prepareDispatch',
      'signScheduleDeclaration',
      'signPermissionResponse',
      'irohReady',
      'irohPath',
      'irohCall',
      'inspectCachedState',
      'readMachineSharing',
      'updateMachineSharing',
      'acceptDispatchResponse',
      'contentStreamsToken',
      'contentStreamGcToken',
      'removeMember',
      'setMemberRole',
      'transferOwnership',
      'refresh',
      'prepareCreation',
      'recordCreated',
      'open',
      'close',
      'status',
      'upgradeHalt',
      'readIdentity',
      'resetIdentity',
      'resetLocalAgent',
      'ingestLedgerRecords',
      'ledgerView',
      'managementState',
      'updateKeys',
      'revokeDevice',
      'revokeDeviceAndRotate',
      'createRecoveryVault',
      'saveRecoveryVaultFile',
      'setRecoveryPassword',
      'removeRecoveryPassword',
      'inspectRecoveryFile',
      'recoveryReplacementPlan',
      'beginRecoveryReplacement',
      'replaceRecoveryVault',
      'continueRecoveryReplacement',
      'abandonRecoveryReplacement',
      'recentAccountSecurityEvents',
      'setupWorkspaceRecovery',
      'setupRecoveryForWorkspaces',
      'restoreFromRecoveryFile',
      'recoveryPasskeyAvailable',
      'addRecoveryPasskey',
      'recoveryPasskeyDefaultLabel',
      'listRecoveryPasskeys',
      'removeRecoveryPasskey'
    ]).has(match![2]!)
  return group !== undefined && INVOKE_SERVICE_GROUP_VALUES.has(group)
}

// Mirrors `E2EE_CLIENT_LOSS_PROBE` in `@lody/shared/electron-ipc` (pinned by the
// IPC registration test); this policy stays dependency-free for its Node loaders.
export const CLIENT_LOSS_PROBE_POLICY = {
  argument: '--lody-e2ee-client-loss-probe',
  channels: ['e2ee.inspectClientLoss', 'e2ee.clientLossEffects']
} as const

const NEXT_COMMON_INVOKE_CHANNELS = new Set<string>([
  'app.notifyRendererMounted',
  'app.openWindow',
  'app.setNavigationRailVisible'
])
const NEXT_LOCAL_INVOKE_CHANNELS = new Set<string>([
  'app.openExternalUrl',
  'app.setWindowBadge',
  'localProjects.chooseNextDirectory'
])
const NEXT_CLOUD_INVOKE_CHANNELS = new Set<string>([
  'auth.startLogin',
  'auth.cancelLogin',
  'auth.signOut',
  'auth.getLoginState'
])

/** Strict compile-time IPC invoke allowlist for Desktop Next builds. */
export function isNextIpcInvokeChannel(channel: string, cloudBuild: boolean): boolean {
  if (NEXT_COMMON_INVOKE_CHANNELS.has(channel)) return true
  return cloudBuild
    ? NEXT_CLOUD_INVOKE_CHANNELS.has(channel)
    : NEXT_LOCAL_INVOKE_CHANNELS.has(channel)
}

/** E2E-only probe channels: admitted only when main passed its registration argument. */
export function isClientLossProbeChannel(
  channel: string,
  argv: readonly string[] = process.argv
): boolean {
  return (
    (CLIENT_LOSS_PROBE_POLICY.channels as readonly string[]).includes(channel) &&
    argv.includes(CLIENT_LOSS_PROBE_POLICY.argument)
  )
}
