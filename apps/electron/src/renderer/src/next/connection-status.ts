/** Snapshot of the attached local workspace. Every operation checks its own permissions. */
export type ConnectionStatus = {
  cloud: 'notApplicable'
  access: 'owner' | 'unconfirmed'
  permissions: 'readWrite' | 'readOnly' | 'unknown'
  meta: 'ready' | 'unavailable' | 'unknown'
  agent: 'starting' | 'running' | 'draining' | 'stopped'
}

export type ConnectionState = 'connecting' | 'connected' | 'disconnected'

/** Authoritative transport disconnect reason (separate from browser network hints). */
export type DisconnectReason = 'lost' | 'revoked' | 'failed'

export function shouldAutoReconnect(
  phase: ConnectionState,
  reason: DisconnectReason | null,
  attempts: number,
  maxAttempts = 3
): boolean {
  return phase === 'disconnected' && reason !== 'revoked' && attempts < maxAttempts
}

export function disconnectReasonKey(
  phase: ConnectionState,
  reason: DisconnectReason | null
): DisconnectReason | null {
  return phase === 'disconnected' ? reason : null
}

export function canShowWorkspaceStatus(
  phase: ConnectionState,
  reason: DisconnectReason | null,
  hasClient: boolean
): boolean {
  return phase === 'connected' && reason === null && hasClient
}
