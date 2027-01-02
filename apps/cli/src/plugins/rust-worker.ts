import { randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { Effect } from 'effect';
import { getLodyDataDir } from '@lody/shared/node/installation-profile';
import type { InternalMachineInput } from '@lody/shared/plugins/internal-machine-contract';
import type { PluginMachineRequest } from '@lody/shared/plugins/machine-rpc';
import type { PluginManifest } from '@lody/shared/plugins/manifest-schema';
import { formatErrorMessage } from '@/utils/format-error';
import { installCliHttpGlobalDispatcher } from '@/utils/http-transport';
import { rootLogger, routeLoggerToStderr } from '@/utils/logger';
import { eraseIdentityPluginCustody, identityPluginVault } from './identity-plugin-vault';
import {
  makePluginApproval,
  pluginControlEnvelope,
  type PluginControlEnvelope,
} from './plugin-control-approval';
import { makePluginRuntime, Registry, type PluginRuntime } from './plugin-runtime';
import { PluginHost } from './workflow/plugin-host';
import {
  createSessionMcpManager,
  type BindSessionMcpFrame,
  type ReleaseSessionMcpFrame,
} from './rust-worker-mcp';
import {
  createWorkflowProviderManager,
  type AcquireWorkflowProviderFrame,
  type ReleaseWorkflowProviderFrame,
} from './rust-worker-provider';

type MachineRpcFrame = {
  id: number;
  kind: 'machine-rpc';
  workspaceId: string;
  machineId: string;
  userId: string;
  machineOwner: boolean;
  encrypted?: boolean;
  encryptedRoot?: string;
  scopeGrant?: { projectId?: string; sessionId?: string };
  targetDevice?: string;
  declaredGrantSignature?: string;
  request: PluginMachineRequest;
};

type PluginControlFrame = {
  id: number;
  kind: 'plugin-control';
  workspaceId: string;
  machineId: string;
  encrypted?: boolean;
  encryptedRoot?: string;
  body: unknown;
};

type StopWorkspaceFrame = {
  id: number;
  kind: 'stop-workspace';
  workspaceId: string;
  root?: string;
};

type EraseIdentityPluginsFrame = {
  id: number;
  kind: 'erase-identity-plugins';
  workspaceId: string;
  root: string;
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

type SessionEventFrame = {
  id: number;
  kind: 'session-event';
  workspaceId: string;
  machineId: string;
  encrypted?: boolean;
  encryptedRoot?: string;
  frame: Omit<Extract<InternalMachineInput, { type: 'event' }>, 'contextId'>;
};

type WorkerFrame =
  | MachineRpcFrame
  | PluginControlFrame
  | BindSessionMcpFrame
  | ReleaseSessionMcpFrame
  | AcquireWorkflowProviderFrame
  | ReleaseWorkflowProviderFrame
  | StopWorkspaceFrame
  | EraseIdentityPluginsFrame
  | SessionEventFrame
  | ShutdownFrame;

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

  const validateEncryptedRoot = (candidate: string | undefined): string | null => {
    if (!candidate || !path.isAbsolute(candidate)) return null;
    const rawParts = candidate.split(/[/\\]+/);
    if (rawParts.includes('..') || rawParts.includes('.')) return null;
    const dataRoot = path.resolve(resolveDataDir());
    const e2eeBase = path.join(dataRoot, 'e2ee');
    const resolved = path.resolve(candidate);
    if (!resolved.startsWith(e2eeBase + path.sep)) return null;
    const rel = path.relative(e2eeBase, resolved);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    const relParts = rel.split(path.sep);
    if (relParts.length < 2 || relParts[relParts.length - 1] !== 'plugins') return null;
    let current = dataRoot;
    for (const segment of ['e2ee', ...relParts]) {
      current = path.join(current, segment);
      try {
        const st = lstatSync(current);
        if (st.isSymbolicLink() || !st.isDirectory()) return null;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') break;
        return null;
      }
    }
    return resolved;
  };
  const sessionMcp = createSessionMcpManager(callHost);
  const workflowProviders = createWorkflowProviderManager(callHost);

  const getRuntime = (
    workspaceId: string,
    machineId: string,
    encryptedRoot?: string
  ): Promise<PluginRuntime> => {
    const root =
      encryptedRoot ?? path.join(resolveDataDir(), 'plugins', encodeURIComponent(workspaceId));
    const key = `${workspaceId}\0${machineId}\0${root}`;
    const existing = runtimes.get(key);
    if (existing) return existing;

    const creating = (async () => {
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
        encryptedRoot ? identityPluginVault(root) : undefined,
        undefined,
        async () => !shuttingDown,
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
    await sessionMcp.releaseAllMcp();
    const pending = [...runtimes.values()];
    runtimes.clear();
    await Promise.allSettled(
      pending.map(async (promise) => {
        const rt = await promise.catch(() => undefined);
        if (rt) await rt.dispose().catch(() => undefined);
      })
    );
  };

  const disposeMatching = async (workspaceId: string, root?: string) => {
    await sessionMcp.releaseWorkspaceMcp(workspaceId);
    const targetRoot = root ? path.resolve(root) : undefined;
    const matched: Promise<PluginRuntime>[] = [];
    for (const [key, promise] of runtimes.entries()) {
      const [ws, , rtRoot] = key.split('\0');
      if (ws === workspaceId && (!targetRoot || rtRoot === targetRoot)) {
        runtimes.delete(key);
        matched.push(promise);
      }
    }
    await Promise.allSettled(
      matched.map(async (promise) => {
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
    let encRoot: string | undefined;
    if (frame.encrypted) {
      const validated = validateEncryptedRoot(frame.encryptedRoot);
      if (!validated) {
        send({
          id: frame.id,
          ok: false,
          code: 'forbidden',
          error: 'Encrypted plugin root required',
        });
        return;
      }
      encRoot = validated;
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
      frame.request.params.action === 'manage-workflow-grant' &&
      (!frame.encrypted ||
        !frame.machineOwner ||
        !frame.targetDevice ||
        !frame.declaredGrantSignature)
    ) {
      send({
        id: frame.id,
        ok: false,
        code: 'forbidden',
        error: 'Signed owner grant required',
      });
      return;
    }
    if (
      !frame.encrypted &&
      frame.request.method === 'plugin/control' &&
      frame.request.params.action !== 'inspect'
    ) {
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
      const runtime = await getRuntime(frame.workspaceId, frame.machineId, encRoot);
      const result = await runtime.runPromise(
        Effect.flatMap(Registry, (registry) =>
          registry.machineRpc(frame.request, {
            ...frame.scopeGrant,
            userId: frame.userId,
            machineOwner: frame.machineOwner,
            ...(frame.targetDevice ? { targetDevice: frame.targetDevice } : {}),
            ...(frame.declaredGrantSignature
              ? {
                  declaredGrantSignature: frame.declaredGrantSignature,
                  workflowCurrent: () => !shuttingDown,
                }
              : {}),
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
    let encRoot: string | undefined;
    let targetWorkspaceId = frame.workspaceId;
    if (body.encryptedWorkspaceId || frame.encrypted) {
      const validated = validateEncryptedRoot(frame.encryptedRoot);
      if (!frame.encrypted || !validated) {
        send({
          id: frame.id,
          ok: false,
          code: 'forbidden',
          error: 'Encrypted plugin root required',
        });
        return;
      }
      encRoot = validated;
      targetWorkspaceId = body.encryptedWorkspaceId ?? frame.workspaceId;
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
      const runtime = await getRuntime(targetWorkspaceId, frame.machineId, encRoot);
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

  const handleSessionEvent = async (frame: SessionEventFrame) => {
    if (isSafeMode() || shuttingDown) {
      send({ id: frame.id, ok: true, result: { delivered: false } });
      return;
    }
    let encRoot: string | undefined;
    if (frame.encrypted) {
      const validated = validateEncryptedRoot(frame.encryptedRoot);
      if (!validated) {
        send({
          id: frame.id,
          ok: false,
          code: 'forbidden',
          error: 'Encrypted plugin root required',
        });
        return;
      }
      encRoot = validated;
    }
    try {
      const runtime = await getRuntime(frame.workspaceId, frame.machineId, encRoot);
      await runtime.runPromise(
        Effect.flatMap(PluginHost, (host) => host.broadcast(frame.frame, async () => !shuttingDown))
      );
      send({ id: frame.id, ok: true, result: { delivered: true } });
    } catch (err) {
      send({
        id: frame.id,
        ok: false,
        code: 'internal',
        error: formatErrorMessage(err),
      });
    }
  };

  const handleBindSessionMcp = async (frame: BindSessionMcpFrame) => {
    const workflowSelected =
      (frame.mcpServerIds ?? []).some((id) => id.startsWith('plugin:')) ||
      !!frame.agentRoleId?.startsWith('plugin:');
    if (isSafeMode() || shuttingDown) {
      if (workflowSelected) {
        send({
          id: frame.id,
          ok: false,
          code: 'forbidden',
          error: 'Workflow server forbidden',
        });
      } else {
        send({ id: frame.id, ok: true, result: { servers: [] } });
      }
      return;
    }
    let encRoot: string | undefined;
    if (frame.encrypted) {
      const validated = validateEncryptedRoot(frame.encryptedRoot);
      if (!validated) {
        send({
          id: frame.id,
          ok: false,
          code: 'forbidden',
          error: 'Encrypted plugin root required',
        });
        return;
      }
      encRoot = validated;
    }
    const root =
      encRoot ?? path.join(resolveDataDir(), 'plugins', encodeURIComponent(frame.workspaceId));
    try {
      const runtime = await getRuntime(frame.workspaceId, frame.machineId, encRoot);
      const servers = await sessionMcp.bindSessionMcp(runtime, root, frame, () => shuttingDown);
      send({ id: frame.id, ok: true, result: { servers } });
    } catch (err) {
      const code =
        typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string'
          ? err.code
          : 'internal';
      send({
        id: frame.id,
        ok: false,
        code,
        error: formatErrorMessage(err),
      });
    }
  };

  const handleReleaseSessionMcp = async (frame: ReleaseSessionMcpFrame) => {
    try {
      await sessionMcp.releaseSessionMcp(frame);
      send({ id: frame.id, ok: true, result: { released: true } });
    } catch (err) {
      send({
        id: frame.id,
        ok: false,
        code: 'internal',
        error: formatErrorMessage(err),
      });
    }
  };

  const handleAcquireWorkflowProvider = async (frame: AcquireWorkflowProviderFrame) => {
    if (isSafeMode() || shuttingDown) {
      send({
        id: frame.id,
        ok: false,
        code: 'unavailable',
        error: 'Workflow provider unavailable',
      });
      return;
    }
    let encRoot: string | undefined;
    if (frame.encrypted) {
      const validated = validateEncryptedRoot(frame.encryptedRoot);
      if (!validated) {
        send({
          id: frame.id,
          ok: false,
          code: 'forbidden',
          error: 'Encrypted plugin root required',
        });
        return;
      }
      encRoot = validated;
    }
    const root =
      encRoot ?? path.join(resolveDataDir(), 'plugins', encodeURIComponent(frame.workspaceId));
    try {
      const runtime = await getRuntime(frame.workspaceId, frame.machineId, encRoot);
      const result = await workflowProviders.acquireProvider(runtime, root, frame);
      send({ id: frame.id, ok: true, result });
    } catch (err) {
      const code =
        typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string'
          ? err.code
          : 'unavailable';
      send({
        id: frame.id,
        ok: false,
        code,
        error: formatErrorMessage(err),
      });
    }
  };

  const handleReleaseWorkflowProvider = (frame: ReleaseWorkflowProviderFrame) => {
    workflowProviders.releaseProvider(frame.leaseId);
    send({ id: frame.id, ok: true, result: { released: true } });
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
    if (frame.kind === 'session-event') {
      track(handleSessionEvent(frame));
      return;
    }
    if (frame.kind === 'machine-rpc') {
      track(handleMachineRpc(frame));
      return;
    }
    if (frame.kind === 'plugin-control') {
      track(handlePluginControl(frame));
      return;
    }
    if (frame.kind === 'bind-session-mcp') {
      track(handleBindSessionMcp(frame));
      return;
    }
    if (frame.kind === 'release-session-mcp') {
      track(handleReleaseSessionMcp(frame));
      return;
    }
    if (frame.kind === 'workflow-provider-acquire') {
      track(handleAcquireWorkflowProvider(frame));
      return;
    }
    if (frame.kind === 'workflow-provider-release') {
      handleReleaseWorkflowProvider(frame);
      return;
    }
    if (frame.kind === 'stop-workspace') {
      track(
        disposeMatching(frame.workspaceId, frame.root)
          .then(() => {
            send({ id: frame.id, ok: true, result: { stopped: true } });
          })
          .catch((err) => {
            send({ id: frame.id, ok: false, code: 'internal', error: formatErrorMessage(err) });
          })
      );
      return;
    }
    if (frame.kind === 'erase-identity-plugins') {
      track(
        (async () => {
          const validated = validateEncryptedRoot(frame.root);
          if (!validated) {
            send({
              id: frame.id,
              ok: false,
              code: 'forbidden',
              error: 'Encrypted plugin root required',
            });
            return;
          }
          await disposeMatching(frame.workspaceId, validated);
          await eraseIdentityPluginCustody(validated);
          send({ id: frame.id, ok: true, result: { erased: true } });
        })().catch((err) => {
          send({ id: frame.id, ok: false, code: 'internal', error: formatErrorMessage(err) });
        })
      );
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
