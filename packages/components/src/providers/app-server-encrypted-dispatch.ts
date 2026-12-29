import { callEncryptedReadFeature } from '@lody/loro-streams-rpc';
import type {
  E2eeDispatchAck,
  E2eeDispatchInput,
  E2eeFeatureInput,
  E2eePreparedDispatch,
} from '@lody/shared/e2ee-rpc';
import type {
  LocalMachineRpcRequest,
  LocalMachineRpcResponse,
} from '@lody/shared/local-machine-rpc';
import type { LodyIpcInvokeBridge } from '@/lib/electron-ipc-client';
import { requestFailureCode } from '@/lib/e2ee-actionable-failure';
import { E2EE_MACHINE_NOT_SHARED, EncryptedPrepareTimeout } from '@/lib/encrypted-dispatch-outcome';

const PREPARE_DEADLINE_MS = 200;
const DISPATCH_TIMEOUT_MS = 2_500;
const DEFAULT_FEATURE_TIMEOUT_MS = 30_000;

function raceWithAbort<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) {
    work.catch(() => {});
    return Promise.reject(new Error('e2ee_rpc_aborted'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(new Error('e2ee_rpc_aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      }
    );
  });
}

/**
 * Encrypted Machine RPC client routed through `lody-app-server`'s
 * `desktopWorkspace` bridge so the renderer opens no `e2ee-rpc` Loro Streams
 * WebSocket or HTTP connection.
 */
export function createAppServerEncryptedDispatch(options: {
  bridge: LodyIpcInvokeBridge;
  workspaceId: string;
  prepare: (machineId: string, input: E2eeDispatchInput) => Promise<E2eePreparedDispatch>;
  prepareFeature?: (input: E2eeFeatureInput) => Promise<E2eePreparedDispatch>;
  acceptFeature?: (
    input: E2eeFeatureInput,
    frame: string
  ) => Promise<LocalMachineRpcResponse | null>;
}) {
  let closed = false;
  const withdrawn = new Set<string>();

  const requestFeature = async (
    request: LocalMachineRpcRequest,
    optionsForRequest: {
      requestId?: string;
      expectedDevice?: string;
      onPrepared?: (requesterDevice: string) => void;
      signal?: AbortSignal;
    } = {}
  ): Promise<LocalMachineRpcResponse> => {
    if (closed) throw new Error('e2ee_rpc_unavailable');
    if (optionsForRequest.signal?.aborted) throw new Error('e2ee_rpc_aborted');
    const requestId = optionsForRequest.requestId ?? crypto.randomUUID().replaceAll('-', '');
    const reply = (await raceWithAbort(
      options.bridge.invoke('nativeWorkspaceMeta.sendEncryptedFeatureRpc', {
        workspaceId: options.workspaceId,
        requestId,
        request,
        ...(optionsForRequest.expectedDevice
          ? { expectedDevice: optionsForRequest.expectedDevice }
          : {}),
        timeoutMs: request.timeoutMs ?? DEFAULT_FEATURE_TIMEOUT_MS,
      }),
      optionsForRequest.signal
    )) as { requesterDevice?: string; response?: LocalMachineRpcResponse } | undefined;
    if (optionsForRequest.signal?.aborted) throw new Error('e2ee_rpc_aborted');
    if (reply?.requesterDevice) {
      optionsForRequest.onPrepared?.(reply.requesterDevice);
    }
    return reply?.response && 'ok' in reply.response
      ? reply.response
      : { ok: false, error: 'Encrypted machine request timed out.' };
  };

  return {
    prepare: async (machineId: string, input: E2eeDispatchInput) => {
      if (closed) throw new Error('e2ee_rpc_closed');
      const native = Promise.resolve()
        .then(() => options.prepare(machineId, input))
        .then(
          (prepared) => {
            withdrawn.delete(machineId);
            return prepared;
          },
          (cause: unknown) => {
            if (cause instanceof Error && /(?:^|: )e2ee_machine_not_shared$/.test(cause.message)) {
              withdrawn.add(machineId);
            }
            throw new Error(
              withdrawn.has(machineId)
                ? E2EE_MACHINE_NOT_SHARED
                : /^(?:e2ee_)?upgrade[-_]required$/.test(requestFailureCode(cause) ?? '')
                  ? 'e2ee_upgrade-required'
                  : 'e2ee_rpc_prepare'
            );
          }
        );
      const ready = native.then((original) => {
        if (closed) throw new Error('e2ee_rpc_closed');
        return {
          original,
          send: async (): Promise<E2eeDispatchAck | null> => {
            if (closed) return null;
            const result = (await options.bridge.invoke(
              'nativeWorkspaceMeta.sendEncryptedDispatch',
              {
                workspaceId: options.workspaceId,
                targetMachineId: machineId,
                input,
                requestId: original.requestId,
                prepared: original,
                timeoutMs: DISPATCH_TIMEOUT_MS,
              }
            )) as E2eeDispatchAck | null | undefined;
            return result && typeof result === 'object' && 'type' in result ? result : null;
          },
        };
      });
      ready.catch(() => undefined);
      let timer: ReturnType<typeof setTimeout> | undefined;
      return await Promise.race([
        ready,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () =>
              reject(
                withdrawn.has(machineId)
                  ? new Error(E2EE_MACHINE_NOT_SHARED)
                  : new EncryptedPrepareTimeout(ready)
              ),
            PREPARE_DEADLINE_MS
          );
        }),
      ]).finally(() => clearTimeout(timer));
    },
    requestFeature,
    query: (
      machineId: string,
      method: string,
      params: unknown,
      timeoutMs: number,
      supportsRemoteControl: () => Promise<boolean>
    ) =>
      callEncryptedReadFeature({
        workspaceId: options.workspaceId,
        machineId,
        method,
        params,
        timeoutMs,
        request: requestFeature,
        supportsRemoteControl,
      }),
    warm: async (_requesterDevice: string, _requesterDeviceId: string) => {
      if (closed) return;
      await options.bridge.invoke('nativeWorkspaceMeta.warmEncryptedRpc', {
        workspaceId: options.workspaceId,
      });
    },
    close: async () => {
      closed = true;
    },
  };
}
