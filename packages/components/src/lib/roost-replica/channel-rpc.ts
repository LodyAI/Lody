import type { RoostCloudSyncState } from '@lody/shared';
import { createTabId } from './storage';

export const LEADER_RPC_TIMEOUT_MS = 15_000;
export const INITIAL_WAIT_TIMEOUT_MS = 15_000;

export type SyncChannelMessage =
  | { readonly kind: 'leader-announced'; readonly fromTabId: string }
  | { readonly kind: 'local-write'; readonly fromTabId: string; readonly turnId?: string }
  | {
      readonly kind: 'remote-applied';
      readonly fromTabId: string;
      readonly changedIds?: readonly string[];
    }
  | { readonly kind: 'request-refresh'; readonly fromTabId: string; readonly canWrite?: boolean }
  | { readonly kind: 'request-older'; readonly fromTabId: string; readonly requestId: string }
  | {
      readonly kind: 'older-done';
      readonly fromTabId: string;
      readonly requestId: string;
      readonly ok: boolean;
      readonly error?: string;
      readonly httpStatus?: number;
      readonly refused?: boolean;
      readonly transportError?: boolean;
    }
  | { readonly kind: 'request-backfill'; readonly fromTabId: string; readonly requestId: string }
  | {
      readonly kind: 'backfill-done';
      readonly fromTabId: string;
      readonly requestId: string;
      readonly ok: boolean;
      readonly error?: string;
      readonly httpStatus?: number;
      readonly refused?: boolean;
      readonly transportError?: boolean;
    }
  | {
      readonly kind: 'request-upload-ack';
      readonly fromTabId: string;
      readonly requestId: string;
      readonly resumeWriteBlocked?: boolean;
    }
  | {
      readonly kind: 'upload-acked';
      readonly fromTabId: string;
      readonly requestId: string;
      readonly acked: boolean;
      readonly error?: string;
      readonly httpStatus?: number;
      readonly refused?: boolean;
      readonly writeBlocked?: boolean;
    }
  | { readonly kind: 'request-sync-status'; readonly fromTabId: string; readonly requestId: string }
  | {
      readonly kind: 'sync-status';
      readonly fromTabId: string;
      readonly requestId?: string;
      readonly status: RoostCloudSyncState;
      readonly initialized: boolean;
    };

export type ReplicaChannelClient = {
  readonly tabId: string;
  hasChannel(): boolean;
  post(message: SyncChannelMessage): void;
  broadcastSyncStatus(status: RoostCloudSyncState, initialized: boolean, requestId?: string): void;
  notifyLeaderPromoted(): void;
  resendPending(): void;
  resolvePendingKind(kind: SyncChannelMessage['kind'], msg: SyncChannelMessage): void;
  rejectPending(error: unknown): void;
  sendFollowerRequest<TResponse extends SyncChannelMessage>(
    buildRequest: (requestId: string) => SyncChannelMessage,
    matchesResponse: (msg: SyncChannelMessage) => msg is TResponse,
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<TResponse | 'promoted'>;
  onMessage(handler: (msg: SyncChannelMessage) => void): void;
  close(): void;
};

export function createReplicaChannelClient(
  lockName: string,
  disableWebLocks: boolean | undefined,
  abortSignal: AbortSignal
): ReplicaChannelClient {
  const tabId = createTabId();
  let channel: BroadcastChannel | undefined;
  if (!disableWebLocks && typeof globalThis.BroadcastChannel === 'function') {
    try {
      channel = new BroadcastChannel(lockName);
    } catch {
      channel = undefined;
    }
  }

  const leaderPromotedWakes = new Set<() => void>();
  const pendingRequests = new Map<
    string,
    {
      readonly kind: SyncChannelMessage['kind'];
      readonly resolve: (message: SyncChannelMessage) => void;
      readonly reject: (error: unknown) => void;
      readonly resend: () => void;
    }
  >();

  const post = (message: SyncChannelMessage): void => {
    try {
      channel?.postMessage(message);
    } catch {}
  };

  return {
    tabId,
    hasChannel: () => channel !== undefined,
    post,
    broadcastSyncStatus(status, initialized, requestId) {
      post({
        kind: 'sync-status',
        fromTabId: tabId,
        ...(requestId !== undefined ? { requestId } : {}),
        status,
        initialized,
      });
    },
    notifyLeaderPromoted() {
      post({ kind: 'leader-announced', fromTabId: tabId });
      for (const wake of leaderPromotedWakes) wake();
    },
    resendPending() {
      for (const pending of [...pendingRequests.values()]) pending.resend();
    },
    resolvePendingKind(kind, msg) {
      for (const pending of [...pendingRequests.values()]) {
        if (pending.kind === kind) pending.resolve(msg);
      }
    },
    rejectPending(error) {
      for (const pending of pendingRequests.values()) pending.reject(error);
      pendingRequests.clear();
    },
    sendFollowerRequest(buildRequest, matchesResponse, timeoutMs, signal) {
      if (!channel) return Promise.resolve('promoted');
      const requestId = createTabId();
      return new Promise((resolve, reject) => {
        let settled = false;
        const cleanup = () => {
          pendingRequests.delete(requestId);
          leaderPromotedWakes.delete(onPromoted);
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          abortSignal.removeEventListener('abort', onAbort);
        };
        const finish = (value: Parameters<typeof resolve>[0]) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(value);
        };
        const fail = (error: unknown) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        };
        const onPromoted = () => finish('promoted');
        const onAbort = () => fail(new DOMException('Aborted', 'AbortError'));
        const timer = setTimeout(() => {
          fail(
            Object.assign(new Error('Roost leader request timed out'), { name: 'TimeoutError' })
          );
        }, timeoutMs);
        const request = buildRequest(requestId);
        pendingRequests.set(requestId, {
          kind: request.kind,
          resolve: (msg) => {
            if (matchesResponse(msg)) finish(msg);
          },
          reject: fail,
          resend: () => {
            if (!settled) post(request);
          },
        });
        leaderPromotedWakes.add(onPromoted);
        signal?.addEventListener('abort', onAbort, { once: true });
        abortSignal.addEventListener('abort', onAbort, { once: true });
        post(request);
      });
    },
    onMessage(handler) {
      if (!channel) return;
      channel.addEventListener('message', (event: MessageEvent<SyncChannelMessage>) => {
        const msg = event.data;
        if (!msg || typeof msg !== 'object' || msg.fromTabId === tabId || abortSignal.aborted) {
          return;
        }
        if ('requestId' in msg && typeof msg.requestId === 'string') {
          const pending = pendingRequests.get(msg.requestId);
          if (pending) {
            pending.resolve(msg);
            return;
          }
        }
        handler(msg);
      });
    },
    close() {
      leaderPromotedWakes.clear();
      pendingRequests.clear();
      try {
        channel?.close();
      } catch {}
      channel = undefined;
    },
  };
}
