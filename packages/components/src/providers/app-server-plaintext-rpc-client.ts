import {
  LoroStreamsGatewayError,
  type createLoroStreamsJsonStreamClient,
} from '@lody/loro-streams-rpc';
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
  if (typeof status === 'number' && Number.isFinite(status)) {
    return new LoroStreamsGatewayError(message, status);
  }
  return new Error(message);
}

function rethrowRpcGatewayError(error: unknown): never {
  if (error instanceof LoroStreamsGatewayError) {
    throw error;
  }
  const message = error instanceof Error ? error.message : String(error);
  const match = /\brpc_stream_http_(\d{3})\b/.exec(message);
  if (match) {
    throw new LoroStreamsGatewayError(message, Number(match[1]));
  }
  throw error instanceof Error ? error : new Error(message);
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
      try {
        await bridge.invoke('nativeWorkspaceMeta.ensurePlaintextRpcStream', {
          workspaceId,
          streamId,
          ...(retentionSeconds !== undefined ? { retentionSeconds } : {}),
        });
      } catch (error) {
        rethrowRpcGatewayError(error);
      }
    },
    async appendJson(streamId, payload) {
      try {
        await bridge.invoke('nativeWorkspaceMeta.appendPlaintextRpcRequest', {
          workspaceId,
          streamId,
          payload,
        });
      } catch (error) {
        rethrowRpcGatewayError(error);
      }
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
