import type { SessionId } from './ids';

export type RoostCloudSyncState = {
  phase:
    | 'idle'
    | 'checking'
    | 'pending'
    | 'owner-required'
    | 'syncing'
    | 'ready'
    | 'retrying'
    | 'refused';
  httpStatus?: number;
  newerVersionPending?: boolean;
  writeBlocked?: boolean;
};

export type RoostHistorySyncState = RoostCloudSyncState & { source: 'machine' | 'streams' };

export class RoostCloudHistoryRequestError extends Error {
  constructor(readonly status: number) {
    super(`Roost history request failed (HTTP ${status})`);
    this.name = 'RoostCloudHistoryRequestError';
  }

  get retryable(): boolean {
    return this.status >= 500 || this.status === 408 || this.status === 409 || this.status === 429;
  }
}

export class RoostCloudHistoryTransportError extends Error {
  constructor(options?: ErrorOptions) {
    super('Roost history transport is unavailable', options);
    this.name = 'RoostCloudHistoryTransportError';
  }
}

export function roostHistorySourceId(sessionId: SessionId, generation: 'root' | string): string {
  const root = `lody-session:${sessionId}`;
  return generation === 'root' ? root : `${root}:generation:${generation}`;
}
