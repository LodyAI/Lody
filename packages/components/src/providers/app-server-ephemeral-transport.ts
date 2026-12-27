import type { TransportError } from '@loro-dev/streams-crdt';
import type { LodyIpcInvokeBridge } from '@/lib/electron-ipc-client';
import type {
  EphemeralRoomStoreEvent,
  EphemeralRoomStoreLike,
  EphemeralRoomTransportLike,
} from './ephemeral-room-transport';

export type AppServerEphemeralChannel = 'presence' | 'prompt-suggestions' | 'machine-monitor';

type EphemeralConnectionStatus =
  | 'connecting'
  | 'joined'
  | 'reconnecting'
  | 'disconnected'
  | 'error';

type EphemeralPushPayload = {
  observationId?: string;
  event?:
    | { kind: 'entries'; entries?: Record<string, unknown>; syncState?: string }
    | { kind: 'syncState'; syncState?: string }
    | { kind: 'invalidated' };
};

export type AppServerEphemeralStore = EphemeralRoomStoreLike & {
  set(key: string, value: unknown): void;
  delete(key: string): void;
  applyRemoteSnapshot(entries: Record<string, unknown>): void;
};

function isAppServerEphemeralStore(
  store: EphemeralRoomStoreLike
): store is AppServerEphemeralStore {
  return (
    'applyRemoteSnapshot' in store &&
    typeof (store as Partial<AppServerEphemeralStore>).applyRemoteSnapshot === 'function'
  );
}

const SYNC_STATE_TO_EPHEMERAL_STATUS: Record<string, EphemeralConnectionStatus> = {
  synced: 'joined',
  connecting: 'connecting',
  reconnecting: 'reconnecting',
  disconnected: 'disconnected',
  error: 'error',
};

const NATIVE_EPHEMERAL_EVENT_CHANNEL = 'nativeWorkspaceMeta.ephemeral';

function networkError(error: unknown): TransportError {
  return {
    code: 'network_error',
    retryable: true,
    message: error instanceof Error ? error.message : String(error),
  };
}

function valuesEqual(a: unknown, b: unknown, depth = 0): boolean {
  if (Object.is(a, b)) return true;
  if (depth > 32) return false;
  if (typeof a !== 'object' || a === null || typeof b !== 'object' || b === null) {
    return false;
  }
  const aIsArray = Array.isArray(a);
  if (aIsArray !== Array.isArray(b)) return false;
  if (aIsArray) {
    const bArr = b as unknown[];
    if (a.length !== bArr.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!valuesEqual(a[i], bArr[i], depth + 1)) return false;
    }
    return true;
  }
  const aProto = Object.getPrototypeOf(a);
  const bProto = Object.getPrototypeOf(b);
  if (aProto !== bProto) return false;
  if (aProto !== Object.prototype && aProto !== null) return false;
  const aObj = a as Record<string, unknown>;
  const bObj = b as Record<string, unknown>;
  const aKeys = Object.keys(aObj);
  const bKeys = Object.keys(bObj);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.hasOwn(bObj, key)) return false;
    if (!valuesEqual(aObj[key], bObj[key], depth + 1)) return false;
  }
  return true;
}

/**
 * Ephemeral room store/transport backed by `lody-app-server`'s `desktopWorkspace`
 * (`observeEphemeral` / `setEphemeral`) so the renderer opens no Loro Streams
 * connections or WASM `EphemeralStore`.
 */
export function createAppServerEphemeralAdapter(options: {
  bridge: LodyIpcInvokeBridge;
  workspaceId: string;
  channel: AppServerEphemeralChannel;
  ttlMs: number;
  readOnly?: boolean;
  onWarning?: (message: string, context?: Record<string, unknown>) => void;
}) {
  const { bridge, workspaceId, channel, ttlMs, readOnly, onWarning } = options;

  const createStore = (): AppServerEphemeralStore => {
    const entries = new Map<string, unknown>();
    const listeners = new Set<(event?: EphemeralRoomStoreEvent) => void>();
    let destroyed = false;

    const emit = (event: EphemeralRoomStoreEvent) => {
      if (destroyed) return;
      for (const listener of Array.from(listeners)) {
        listener(event);
      }
    };

    const writeRemote = (key: string, value: unknown | null) => {
      if (readOnly || destroyed) return;
      void bridge
        .invoke('nativeWorkspaceMeta.setEphemeral', {
          workspaceId,
          channel,
          key,
          value,
          ttlMs,
        })
        .catch((error: unknown) => {
          onWarning?.(`app-server ephemeral write failed (${channel})`, { error });
        });
    };

    const store: AppServerEphemeralStore = {
      getAllStates() {
        return Object.fromEntries(entries);
      },
      subscribe(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      set(key, value) {
        if (destroyed) return;
        const existed = entries.has(key);
        entries.set(key, value);
        emit({
          by: 'local',
          added: existed ? [] : [key],
          updated: existed ? [key] : [],
          removed: [],
        });
        writeRemote(key, value);
      },
      delete(key) {
        if (destroyed) return;
        const existed = entries.delete(key);
        if (existed) {
          emit({ by: 'local', added: [], updated: [], removed: [key] });
        }
        writeRemote(key, null);
      },
      applyRemoteSnapshot(snapshot) {
        if (destroyed) return;
        const added: string[] = [];
        const updated: string[] = [];
        const removed: string[] = [];
        for (const key of Array.from(entries.keys())) {
          if (!(key in snapshot)) {
            entries.delete(key);
            removed.push(key);
          }
        }
        for (const [key, nextVal] of Object.entries(snapshot)) {
          if (!entries.has(key)) {
            entries.set(key, nextVal);
            added.push(key);
          } else if (!valuesEqual(entries.get(key), nextVal)) {
            entries.set(key, nextVal);
            updated.push(key);
          }
        }
        if (added.length > 0 || updated.length > 0 || removed.length > 0) {
          emit({ by: 'import', added, updated, removed });
        }
      },
      destroy() {
        destroyed = true;
        listeners.clear();
        entries.clear();
      },
    };
    return store;
  };

  const createTransport = (args: { store: EphemeralRoomStoreLike }): EphemeralRoomTransportLike => {
    if (!isAppServerEphemeralStore(args.store)) {
      throw new Error(`app_server_ephemeral_store_mismatch (${channel})`);
    }
    const store = args.store;
    const applySnapshot = (snapshot: Record<string, unknown>) => {
      store.applyRemoteSnapshot(snapshot);
    };
    let observationId: string | null = null;
    let detachListener: (() => void) | null = null;
    let closed = false;

    const release = () => {
      const id = observationId;
      observationId = null;
      detachListener?.();
      detachListener = null;
      if (id) {
        void bridge.invoke('nativeWorkspaceMeta.release', { observationId: id }).catch(() => {});
      }
    };

    return {
      async join(joinOptions) {
        if (closed) {
          return { ok: false as const, error: networkError('ephemeral_transport_closed') };
        }
        const id = crypto.randomUUID();
        observationId = id;
        let currentStatus: EphemeralConnectionStatus = 'connecting';
        let emittedStatus: EphemeralConnectionStatus | null = null;
        const statusListeners = new Set<(status: EphemeralConnectionStatus) => void>();
        const emitStatus = (syncState: string | undefined) => {
          const nextStatus =
            (syncState && SYNC_STATE_TO_EPHEMERAL_STATUS[syncState]) || 'connecting';
          if (emittedStatus === nextStatus) return;
          emittedStatus = nextStatus;
          currentStatus = nextStatus;
          joinOptions?.onStatusChange?.(currentStatus);
          for (const listener of statusListeners) listener(currentStatus);
        };
        const unsub = bridge.on?.(NATIVE_EPHEMERAL_EVENT_CHANNEL, (raw) => {
          if (closed || observationId !== id) return;
          const payload = raw as EphemeralPushPayload | undefined;
          if (payload?.observationId !== id || !payload.event) return;
          const ev = payload.event;
          if (ev.kind === 'invalidated') {
            emitStatus('disconnected');
            return;
          }
          if (ev.kind === 'syncState') {
            emitStatus(ev.syncState);
            return;
          }
          if (ev.kind === 'entries') {
            applySnapshot(ev.entries ?? {});
            if (ev.syncState) emitStatus(ev.syncState);
          }
        });
        detachListener = unsub ?? null;

        try {
          const initial = (await bridge.invoke('nativeWorkspaceMeta.observeEphemeral', {
            workspaceId,
            observationId: id,
            channel,
          })) as { entries?: Record<string, unknown>; syncState?: string } | undefined;
          if (closed || observationId !== id) {
            release();
            return { ok: false as const, error: networkError('ephemeral_transport_closed') };
          }
          applySnapshot(initial?.entries ?? {});
          emitStatus(initial?.syncState);
          return {
            ok: true as const,
            value: {
              unsubscribe: () => {
                statusListeners.clear();
                release();
              },
              get connected() {
                return currentStatus === 'joined';
              },
              get status() {
                return currentStatus === 'connecting' ? 'reconnecting' : currentStatus;
              },
              pendingLocalCount: 0,
              writeBlocked: false,
              resumeWrites: () => {},
              onStatusChange: (listener) => {
                statusListeners.add(listener);
                return () => {
                  statusListeners.delete(listener);
                };
              },
              waitUntilSynced: async () => {},
            },
          };
        } catch (error) {
          release();
          return {
            ok: false as const,
            error: networkError(error),
          };
        }
      },
      async close() {
        closed = true;
        release();
      },
    };
  };

  return { createStore, createTransport };
}
