/** Snapshot of the attached local workspace. Every operation checks its own permissions. */
export type ConnectionStatus = {
  cloud: 'notApplicable'
  access: 'owner' | 'unconfirmed'
  permissions: 'readWrite' | 'readOnly' | 'unknown'
  meta: 'ready' | 'unavailable' | 'unknown'
  agent: 'starting' | 'running' | 'draining' | 'stopped'
}

export type ConnectionState = 'connecting' | 'connected' | 'disconnected'
