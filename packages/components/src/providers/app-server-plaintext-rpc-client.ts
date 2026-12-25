import type { createLoroStreamsJsonStreamClient } from '@lody/loro-streams-rpc';
import type { LodyIpcInvokeBridge } from '@/lib/electron-ipc-client';

type LoroStreamsJsonStreamClient = ReturnType<typeof createLoroStreamsJsonStreamClient>;

type RpcPushPayload = {
  observationId?: string;
  event?:
    | { kind: 'batch'; messages?: unknown[]; nextOffset?: string }
    | { kind: 'error'; status?: number | null; message?: string }
    | { kind: 'invalidated' };
};

const NATIVE_RPC_EVENT_CHANNEL = 'nativeWorkspaceMeta.rpc';

function createRpcStreamError(message: string, status?: number | null): Error {
  const error = new Error(message) as Error & { status?: number };
  if (typeof status === 'number') {
    error.status = status;
  }
  return error;
}

/**
 * Plaintext Machine RPC JSON-stream client routed over `lody-app-server`'s
 * `desktopWorkspace` bridge so the renderer opens no Loro Streams connections.
 */
export function createAppServerPlaintextRpcClient(
  bridge: LodyIpcInvokeBridge,
  workspaceId: string
): LoroStreamsJsonStreamClient {
  return {
    webSocketEnabled: false,
    async ensureJsonStream(streamId, retentionSeconds) {
      await bridge.invoke('nativeWorkspaceMeta.ensurePlaintextRpcStream', {
        workspaceId,
        streamId,
        ...(retentionSeconds !== undefined ? { retentionSeconds } : {}),
      });
    },
    async appendJson(streamId, payload) {
      await bridge.invoke('nativeWorkspaceMeta.appendPlaintextRpcRequest', {
        workspaceId,
        streamId,
        payload,
      });
    },
    async readJsonLive(streamId, state, onBatch, options) {
      const signal = options?.signal;
      if (signal?.aborted) return;
      const observationId = crypto.randomUUID();
      let settled = false;
      let finish!: () => void;
      let fail!: (error: Error) => void;
      const done = new Promise<void>((resolve, reject) => {
        finish = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        fail = (error) => {
          if (settled) return;
          settled = true;
          reject(error);
        };
      });

      const onAbort = () => finish();
      signal?.addEventListener('abort', onAbort, { once: true });

      const unsub = bridge.on?.(NATIVE_RPC_EVENT_CHANNEL, (raw) => {
        if (settled) return;
        const payload = raw as RpcPushPayload | undefined;
        if (payload?.observationId !== observationId || !payload.event) return;
        const ev = payload.event;
        if (ev.kind === 'invalidated') {
          fail(createRpcStreamError('RPC response observation invalidated'));
          return;
        }
        if (ev.kind === 'error') {
          fail(createRpcStreamError(ev.message ?? 'RPC response stream error', ev.status));
          return;
        }
        if (ev.kind === 'batch') {
          const nextOffset =
            typeof ev.nextOffset === 'string' && ev.nextOffset.length > 0
              ? ev.nextOffset
              : state.nextOffset;
          state.nextOffset = nextOffset;
          const messages = Array.isArray(ev.messages) ? ev.messages : [];
          void Promise.resolve(
            onBatch({
              messages,
              nextOffset,
              upToDate: true,
            } as Parameters<typeof onBatch>[0])
          ).catch((error: unknown) => {
            fail(error instanceof Error ? error : new Error(String(error)));
          });
        }
      });

      try {
        await bridge.invoke('nativeWorkspaceMeta.observePlaintextRpcResponse', {
          workspaceId,
          observationId,
          streamId,
          offset: state.nextOffset,
        });
        await done;
      } finally {
        signal?.removeEventListener('abort', onAbort);
        unsub?.();
        void bridge.invoke('nativeWorkspaceMeta.release', { observationId }).catch(() => {});
      }
    },
  } as LoroStreamsJsonStreamClient;
}
