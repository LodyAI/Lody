import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { Effect } from 'effect';
import { getLodyDataDir } from '@lody/shared/node/installation-profile';
import type { PluginMachineRequest } from '@lody/shared/plugins/machine-rpc';
import type { PluginManifest } from '@lody/shared/plugins/manifest-schema';
import { formatErrorMessage } from '@/utils/format-error';
import { installCliHttpGlobalDispatcher } from '@/utils/http-transport';
import { rootLogger, routeLoggerToStderr } from '@/utils/logger';
import {
  makePluginApproval,
  pluginControlEnvelope,
  type PluginControlEnvelope,
} from './plugin-control-approval';
import { makePluginRuntime, Registry, type PluginRuntime } from './plugin-runtime';

type MachineRpcFrame = {
  id: number;
  kind: 'machine-rpc';
  workspaceId: string;
  machineId: string;
  userId: string;
  machineOwner: boolean;
  scopeGrant?: { projectId?: string; sessionId?: string };
  request: PluginMachineRequest;
};

type PluginControlFrame = {
  id: number;
  kind: 'plugin-control';
  workspaceId: string;
  machineId: string;
  body: unknown;
};

type ShutdownFrame = {
  id: number;
  kind: 'shutdown';
};

type HostRpcResponse = {
  type: 'host-rpc-response';
  id: string;
  result?: unknown;
  error?: string;
};

type WorkerFrame = MachineRpcFrame | PluginControlFrame | ShutdownFrame;

export type RustPluginWorkerOptions = {
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  approvePluginAction?: (request: object, signal?: AbortSignal) => Promise<boolean>;
  dataDir?: () => string;
  onExit?: (code: number) => void;
};

function isSafeMode(): boolean {
  return process.env.LODY_PLUGIN_SAFE_MODE === '1';
}

export function createRustPluginWorker(options: RustPluginWorkerOptions = {}) {
  const inStream = options.input ?? process.stdin;
  const outStream = options.output ?? process.stdout;
  const approve = options.approvePluginAction ?? makePluginApproval();
  const resolveDataDir = options.dataDir ?? getLodyDataDir;
  const exit = options.onExit ?? ((code: number) => process.exit(code));

  const send = (value: unknown) => outStream.write(JSON.stringify(value) + '\n');
  const runtimes = new Map<string, Promise<PluginRuntime>>();
  const inFlight = new Set<Promise<void>>();
  const pendingHostRpc = new Map<
    string,
    {
      resolve: (value: unknown) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  let shuttingDown = false;

  const callHost = (method: string, params: unknown): Promise<unknown> => {
    if (shuttingDown) return Promise.reject(new Error('Plugin worker is shutting down'));
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingHostRpc.delete(id);
        reject(new Error(`Plugin host RPC '${method}' timed out`));
      }, 30_000);
      timer.unref?.();
      pendingHostRpc.set(id, { resolve, reject, timer });
      try {
        send({ type: 'host-rpc', id, method, params });
      } catch (err) {
        clearTimeout(timer);
        pendingHostRpc.delete(id);
        reject(err instanceof Error ? err : new Error(formatErrorMessage(err)));
      }
    });
  };

  const getRuntime = (workspaceId: string, machineId: string): Promise<PluginRuntime> => {
    const key = `${workspaceId}\0${machineId}`;
    const existing = runtimes.get(key);
    if (existing) return existing;

    const creating = (async () => {
      const root = path.join(resolveDataDir(), 'plugins', encodeURIComponent(workspaceId));
      const projectStore = async (
        manifest: PluginManifest,
        projectId: string,
        changes?: Record<string, string | number | boolean>,
        check?: () => void
      ): Promise<Record<string, string | number | boolean>> => {
        if (!changes && !Object.values(manifest.config ?? {}).some((f) => f.scope === 'project')) {
          return {};
        }
        check?.();
        const res = (await callHost('project-config', {
          workspaceId,
          machineId,
          pluginId: manifest.id,
          projectId,
          ...(changes ? { changes } : {}),
        })) as Record<string, string | number | boolean> | undefined;
        return res ?? {};
      };

      const runtime = makePluginRuntime(
        root,
        workspaceId,
        machineId,
        (message) => rootLogger.warn(message),
        undefined,
        undefined,
        undefined,
        projectStore
      );
      try {
        await runtime.runPromise(Effect.flatMap(Registry, (r) => r.start));
        if (shuttingDown) {
          await runtime.dispose();
          throw new Error('Plugin worker is shutting down');
        }
        return runtime;
      } catch (err) {
        await runtime.dispose().catch(() => undefined);
        runtimes.delete(key);
        throw err;
      }
    })();

    runtimes.set(key, creating);
    return creating;
  };

  const disposeAll = async () => {
    shuttingDown = true;
    for (const [id, entry] of pendingHostRpc) {
      clearTimeout(entry.timer);
      entry.reject(new Error('Plugin worker is shutting down'));
      pendingHostRpc.delete(id);
    }
    const pending = [...runtimes.values()];
    runtimes.clear();
    await Promise.allSettled(
      pending.map(async (promise) => {
        const rt = await promise.catch(() => undefined);
        if (rt) await rt.dispose().catch(() => undefined);
      })
    );
  };

  const handleMachineRpc = async (frame: MachineRpcFrame) => {
    if (isSafeMode()) {
      send({
        id: frame.id,
        ok: false,
        code: 'unavailable',
        error: 'plugin_host_unavailable',
      });
      return;
    }
    if (frame.request.method === 'plugin/session-create') {
      send({
        id: frame.id,
        ok: false,
        code: 'capability_unavailable',
        error: 'plugin_session_create_unavailable',
      });
      return;
    }
    if (
      frame.request.method === 'plugin/control' &&
      frame.request.params.action === 'manage-workflow-grant'
    ) {
      send({
        id: frame.id,
        ok: false,
        code: 'forbidden',
        error: 'Signed owner grant required',
      });
      return;
    }
    if (frame.request.method === 'plugin/control' && frame.request.params.action !== 'inspect') {
      const approved = await approve(frame.request).catch(() => false);
      if (!approved) {
        send({
          id: frame.id,
          ok: false,
          code: 'forbidden',
          error: 'plugin_approval_required',
        });
        return;
      }
    }
    try {
      const runtime = await getRuntime(frame.workspaceId, frame.machineId);
      const result = await runtime.runPromise(
        Effect.flatMap(Registry, (registry) =>
          registry.machineRpc(frame.request, {
            ...frame.scopeGrant,
            userId: frame.userId,
            machineOwner: frame.machineOwner,
            checkProjectWrite: () => {
              if (shuttingDown) throw new Error('Plugin worker is shutting down');
            },
            createSession: async () => {
              throw new Error('plugin_session_create_unavailable');
            },
          })
        )
      );
      send({ id: frame.id, ok: true, result });
    } catch (err) {
      send({
        id: frame.id,
        ok: false,
        code: 'internal',
        error: formatErrorMessage(err),
      });
    }
  };

  const handlePluginControl = async (frame: PluginControlFrame) => {
    if (isSafeMode()) {
      send({
        id: frame.id,
        ok: false,
        code: 'unavailable',
        error: 'plugin_host_unavailable',
      });
      return;
    }
    const parsed = pluginControlEnvelope.safeParse(frame.body);
    if (!parsed.success) {
      send({ id: frame.id, ok: false, code: 'invalid_input', error: 'invalid_request' });
      return;
    }
    const body: PluginControlEnvelope = parsed.data;
    if (body.encryptedWorkspaceId) {
      send({
        id: frame.id,
        ok: false,
        code: 'capability_unavailable',
        error: 'encrypted_plugin_control_unavailable',
      });
      return;
    }
    if (body.command.action !== 'logs' && body.command.action !== 'inspect') {
      const approved = await approve({ machineId: frame.machineId, ...body }).catch(() => false);
      if (!approved) {
        send({
          id: frame.id,
          ok: false,
          code: 'forbidden',
          error: 'plugin_approval_required',
        });
        return;
      }
    }
    try {
      const runtime = await getRuntime(frame.workspaceId, frame.machineId);
      const result = await runtime.runPromise(
        Effect.flatMap(Registry, (registry) => registry.dispatch(body.command))
      );
      send({ id: frame.id, ok: true, result });
    } catch {
      send({
        id: frame.id,
        ok: false,
        code: 'invalid_input',
        error: 'plugin_control_failed',
      });
    }
  };

  const rl = createInterface({ input: inStream, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: WorkerFrame | HostRpcResponse;
    try {
      parsed = JSON.parse(trimmed) as WorkerFrame | HostRpcResponse;
    } catch {
      return;
    }
    if ('type' in parsed && parsed.type === 'host-rpc-response') {
      const waiter = pendingHostRpc.get(parsed.id);
      if (!waiter) return;
      pendingHostRpc.delete(parsed.id);
      clearTimeout(waiter.timer);
      if (parsed.error) waiter.reject(new Error(parsed.error));
      else waiter.resolve(parsed.result);
      return;
    }
    const track = (promise: Promise<void>) => {
      inFlight.add(promise);
      void promise.finally(() => inFlight.delete(promise));
    };
    const frame = parsed as WorkerFrame;
    if (frame.kind === 'shutdown') {
      void Promise.allSettled([...inFlight])
        .then(() => disposeAll())
        .finally(() => {
          send({ id: frame.id, ok: true, result: { stopped: true } });
          rl.close();
          exit(0);
        });
      return;
    }
    if (frame.kind === 'machine-rpc') {
      track(handleMachineRpc(frame));
      return;
    }
    if (frame.kind === 'plugin-control') {
      track(handlePluginControl(frame));
    }
  });

  rl.on('close', () => {
    if (!shuttingDown) {
      void disposeAll().finally(() => exit(0));
    }
  });

  return { disposeAll };
}

function isDirectEntry(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isDirectEntry()) {
  routeLoggerToStderr();
  installCliHttpGlobalDispatcher();
  const worker = createRustPluginWorker();
  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, () => {
      void worker.disposeAll().finally(() => process.exit(0));
    });
  }
}
