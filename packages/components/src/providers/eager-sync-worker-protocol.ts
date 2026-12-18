import type { WorkspaceStreamsMode } from '@lody/shared/workspace-streams-content';
import type { StreamsCrdtShardUrlsOptions } from '@loro-dev/streams-crdt';
import type { LocalLoroDataPlaneConnection } from '@lody/shared/local-loro-transport';

export type LocalSyncMessage = Parameters<LocalLoroDataPlaneConnection['send']>[0];
export type LocalSyncEvent = Parameters<
  Parameters<LocalLoroDataPlaneConnection['onMessage']>[0]
>[0];

export type EagerSyncTransport =
  | { plane: 'local' }
  | {
      plane: 'cloud';
      streamUrl: string;
      shardUrls?: StreamsCrdtShardUrlsOptions;
    };

/**
 * Auth context carried from the worker's Streams transport to the host. The
 * fields the token provider reads are picked explicitly rather than spread, so
 * a future non-cloneable field on the SDK's context cannot break `postMessage`;
 * the SDK's `status` is intentionally not carried because nothing reads it.
 *
 * `previousToken` is the token the gateway just rejected. The host's provider
 * needs it to tell a real rejection from a stale one, so it must cross this
 * boundary rather than the message being reduced to `reason`. `reason` stays a
 * literal union: the provider compares against `'unauthorized'`, and a widened
 * `string` would let a renamed reason compile while silently degrading to the
 * non-refreshing path.
 */
export type EagerSyncAuthContext = {
  reason: 'request' | 'unauthorized';
  previousToken?: string;
};

export type EagerSyncWorkerInput =
  | {
      type: 'start';
      sharingRevision?: number | null;
      content: WorkspaceStreamsMode;
      scope: string;
      workspaceId: string;
      roomId: string;
      peerId: string;
      lastMessageAt: number;
      connected: boolean;
      transport: EagerSyncTransport;
    }
  | { type: 'sharing'; revision: number | null }
  | { type: 'local-event'; event: LocalSyncEvent }
  | { type: 'local-status'; connected: boolean }
  | { type: 'auth-result'; id: number; token?: string };

export type EagerSyncWorkerOutput =
  | { type: 'complete'; outcome: import('./background-sync-coordinator').PrefetchOutcome }
  | { type: 'local-send'; message: LocalSyncMessage }
  | { type: 'auth'; id: number; context?: EagerSyncAuthContext };
