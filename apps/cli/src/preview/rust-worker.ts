import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import * as S from '@lody/shared';
import { formatErrorMessage } from '@/utils/format-error';
import { rootLogger, routeLoggerToStderr } from '@/utils/logger';
import { stopProvablyOwnedPreviewTargetProcess } from './preview-process';
import { PreviewService } from './preview-service';
import { QuickTunnelSession } from './quick-tunnel-session';

type Room = ReturnType<typeof S.getSessionRoomId>;
type RoomMeta = {
  machineId: S.MachineId;
  userId: string;
  localProjectId?: string;
  isArchived?: boolean;
  deleted?: boolean;
};

type Frame = {
  id: number;
  method: string;
  machineId?: string;
  owner: string;
  runtimeBaseUrl: string | null;
  localProjectId?: string;
  isArchived?: boolean;
  deleted?: boolean;
  requireProofForStopProcess?: boolean;
  ownedRootPids?: number[];
  preview?: S.SessionPreviewDocState;
  params: S.PreviewCandidateReportRequest & {
    requestedByUserId: string;
    endpointId: string;
    approval: S.PreviewTargetApproval;
    proof?: S.PreviewControlProof;
    renewEndpointId?: string;
    reason?: string;
    stopProcess?: boolean;
    restart?: boolean;
  };
};

type HostRpcResponse = {
  type: 'host-rpc-response';
  id: string;
  result?: unknown;
  error?: string;
};

export type RustPreviewWorkerOptions = {
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  idleTimeoutMs?: number;
  idleCheckIntervalMs?: number;
  runtimeNonce?: string;
  previewServiceFactory?: (deps: ConstructorParameters<typeof PreviewService>[0]) => PreviewService;
  stopTargetProcess?: (
    target: S.PreviewTarget,
    ownedRootPids: readonly number[]
  ) => Promise<unknown>;
  onExit?: (code: number) => void;
};

const normHost = (h: string) =>
  h
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/, '$1');

const sameOrigin = (a: S.PreviewTarget | undefined, b: S.PreviewTarget) =>
  !!a && a.protocol === b.protocol && normHost(a.host) === normHost(b.host) && a.port === b.port;

const sum = <T extends string>(v?: { status: T; updatedAt?: number }) =>
  v && { status: v.status, updatedAt: v.updatedAt };

function classifyWorkerError(err: unknown): string {
  if (err instanceof SyntaxError) return 'invalid_input';
  if (err && typeof err === 'object' && 'kind' in err && typeof err.kind === 'string')
    return err.kind;
  return 'internal';
}

export function createRustPreviewWorker(options: RustPreviewWorkerOptions = {}) {
  const inStream = options.input ?? process.stdin;
  const outStream = options.output ?? process.stdout;
  const idleTimeoutMs = options.idleTimeoutMs ?? 60_000;
  const idleCheckIntervalMs = options.idleCheckIntervalMs ?? 10_000;
  const runtimeNonce = options.runtimeNonce ?? randomUUID();
  const makeService = options.previewServiceFactory ?? ((deps) => new PreviewService(deps));
  const stopOwned =
    options.stopTargetProcess ??
    ((target, ownedRootPids) =>
      stopProvablyOwnedPreviewTargetProcess(target, { ownedRootPids, logger: rootLogger }));
  const exit = options.onExit ?? ((code: number) => process.exit(code));

  const send = (value: unknown) => outStream.write(JSON.stringify(value) + '\n');
  const endpoints = new Map<string, { workspaceId: string; sessionId: string }>();
  const live = new Set<string>();
  const deviceTunnels = new Map<string, QuickTunnelSession>();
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
    if (shuttingDown) return Promise.reject(new Error('Preview worker is shutting down'));
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingHostRpc.delete(id);
        reject(new Error(`Preview host RPC '${method}' timed out`));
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

  function workspace({ params: { machineId, workspaceId }, owner, runtimeBaseUrl }: Frame) {
    const states = new Map<S.SessionId, S.SessionPreviewDocState>();
    const rooms = new Map<Room, RoomMeta>();
    const roomToSession = new Map<Room, S.SessionId>();
    const revokeOwnedRootPids = new Map<S.SessionId, number[]>();
    const service = makeService({
      machineId,
      workspaceId,
      userId: owner,
      logger: rootLogger,
      runtimeBaseUrl,
      runtimeNonce,
      remotePreview: runtimeBaseUrl
        ? {
            verifyControl: async (input) => {
              const res = (await callHost('verify-control', input)) as {
                requesterUserId?: unknown;
                expiresAt?: unknown;
              };
              if (
                !res ||
                typeof res.requesterUserId !== 'string' ||
                typeof res.expiresAt !== 'number'
              ) {
                throw new Error('Preview authorization response is invalid.');
              }
              return { requesterUserId: res.requesterUserId, expiresAt: res.expiresAt };
            },
          }
        : null,
      verifySessionAccess: async (input) => {
        const res = (await callHost('verify-session-access', {
          workspaceId,
          ...input,
        })) as { allowed?: unknown; message?: unknown };
        return {
          allowed: res?.allowed === true,
          ...(typeof res?.message === 'string' && { message: res.message }),
        };
      },
      stopTargetProcess: async (target, sessionId) => {
        const sid = sessionId ?? ('' as S.SessionId);
        const roots = new Set<number>(revokeOwnedRootPids.get(sid) ?? []);
        const cand = states.get(sid)?.candidate;
        if (
          cand &&
          cand.status !== 'invalid' &&
          cand.status !== 'none' &&
          cand.target &&
          sameOrigin(cand.target, target) &&
          typeof cand.source?.pid === 'number' &&
          Number.isSafeInteger(cand.source.pid) &&
          cand.source.pid > 1
        ) {
          roots.add(cand.source.pid);
        }
        return stopOwned(target, [...roots]);
      },
      workspaceDocument: {
        async getOrCreateSessionDoc(id) {
          return {
            getPreviewState: async () => states.get(id),
            setPreviewState: async (state) => {
              states.set(id, state);
            },
          };
        },
        repo: {
          async getDocMeta(room) {
            const meta = rooms.get(room);
            return meta ? { meta, deleted: meta.deleted === true } : undefined;
          },
          async upsertDocMeta(room, summary) {
            const sessionId = roomToSession.get(room)!;
            const preview = states.get(sessionId);
            const key = JSON.stringify([workspaceId, sessionId]);
            const status = preview?.connection?.status;
            if (status === 'active' || status === 'creating') live.add(key);
            else live.delete(key);
            await callHost('upsert-preview-state', {
              workspaceId,
              sessionId,
              preview,
              summary,
            });
          },
        },
      },
    });
    return {
      workspaceId,
      service,
      states,
      rooms,
      roomToSession,
      revokeOwnedRootPids,
      runtimeBaseUrl,
    };
  }

  const workspaces = new Map<string, ReturnType<typeof workspace>>();
  const deleteSessionEndpoints = (workspaceId: string, sessionId: string) => {
    for (const [eid, scope] of endpoints) {
      if (scope.workspaceId === workspaceId && scope.sessionId === sessionId) endpoints.delete(eid);
    }
  };

  async function run(frame: Frame) {
    if (frame.method === 'machine/preview-control') {
      return {
        type: 'machine/preview-control_response',
        machineId: frame.machineId ?? frame.params?.machineId ?? '',
        success: true,
        runtimeNonce,
      };
    }

    if (frame.method === 'device-preview/tunnel-open') {
      const p = frame.params as unknown as {
        tunnelId: string;
        sessionId: S.SessionId;
        port: number;
        path: string;
      };
      const runtimeBaseUrl = frame.runtimeBaseUrl;
      if (!runtimeBaseUrl || !p?.tunnelId || !p?.sessionId || !p?.port || !p?.path) {
        throw Object.assign(new Error('Invalid device-preview tunnel open parameters'), {
          kind: 'invalid_input',
        });
      }
      const tunnel = new QuickTunnelSession({
        sessionId: p.sessionId,
        target: { protocol: 'http', host: '127.0.0.1', port: p.port, path: p.path },
        visualAnnotation: false,
        runtimeBaseUrl,
        logger: rootLogger,
        now: Date.now,
        renewOnTraffic: false,
      });
      deviceTunnels.set(p.tunnelId, tunnel);
      void tunnel.closed.then(() => {
        if (deviceTunnels.get(p.tunnelId) === tunnel) deviceTunnels.delete(p.tunnelId);
        if (!shuttingDown) {
          try {
            send({ type: 'device-tunnel-closed', tunnelId: p.tunnelId });
          } catch {}
        }
      });
      try {
        const ep = await tunnel.ready;
        return { viewerUrl: ep.viewerUrl, origin: new URL(ep.viewerUrl).origin };
      } catch (err) {
        deviceTunnels.delete(p.tunnelId);
        tunnel.cancel('revoked');
        await tunnel.closed.catch(() => {});
        throw err;
      }
    }

    if (frame.method === 'device-preview/tunnel-activity') {
      const p = frame.params as unknown as { tunnelId: string };
      const active = deviceTunnels.get(p?.tunnelId)?.activity(true) ?? false;
      return { active };
    }

    if (frame.method === 'device-preview/tunnel-close') {
      const p = frame.params as unknown as { tunnelId: string };
      const tunnel = p?.tunnelId ? deviceTunnels.get(p.tunnelId) : undefined;
      if (tunnel) {
        deviceTunnels.delete(p.tunnelId);
        tunnel.cancel('revoked');
        await tunnel.closed.catch(() => {});
      }
      return { closed: true };
    }

    const req = frame.params;
    if (frame.method === 'session/preview-cleanup') {
      deleteSessionEndpoints(req.workspaceId, req.sessionId);
      live.delete(JSON.stringify([req.workspaceId, req.sessionId]));
      const matching = [...workspaces.values()].filter((w) => w.workspaceId === req.workspaceId);
      if (matching.length > 0) {
        for (const w of matching) {
          const room = S.getSessionRoomId(req.sessionId);
          w.roomToSession.set(room, req.sessionId);
          if (!w.rooms.has(room)) {
            w.rooms.set(room, {
              machineId: req.machineId,
              userId: frame.owner || w.rooms.get(room)?.userId || '',
              ...(frame.localProjectId ? { localProjectId: frame.localProjectId } : {}),
              ...(frame.isArchived !== undefined ? { isArchived: frame.isArchived } : {}),
              ...(frame.deleted !== undefined ? { deleted: frame.deleted } : {}),
            });
          }
          if (!w.states.has(req.sessionId) && frame.preview)
            w.states.set(req.sessionId, frame.preview);
          await w.service.closeSessionPreviewForCleanup(
            req.sessionId,
            req.reason ?? 'session_ended'
          );
        }
        return {
          type: 'session/preview-cleanup_response',
          sessionId: req.sessionId,
          success: true,
        };
      }
      if (!frame.owner) {
        return {
          type: 'session/preview-cleanup_response',
          sessionId: req.sessionId,
          success: true,
        };
      }
    }
    const key = JSON.stringify([req.workspaceId, frame.owner, frame.runtimeBaseUrl ?? '']);
    const ws = workspaces.get(key) ?? workspace(frame);
    workspaces.set(key, ws);
    const room = S.getSessionRoomId(req.sessionId);
    ws.roomToSession.set(room, req.sessionId);
    ws.rooms.set(room, {
      machineId: req.machineId,
      userId: frame.owner,
      ...(frame.localProjectId ? { localProjectId: frame.localProjectId } : {}),
      ...(frame.isArchived !== undefined ? { isArchived: frame.isArchived } : {}),
      ...(frame.deleted !== undefined ? { deleted: frame.deleted } : {}),
    });
    if (!ws.states.has(req.sessionId) && frame.preview) ws.states.set(req.sessionId, frame.preview);
    const s = ws.service;

    switch (frame.method) {
      case 'session/preview-candidate-report':
        return s.reportCandidate(req);
      case 'session/preview-status': {
        if (req.proof !== undefined) {
          try {
            await s.authorizeRemoteControl(
              req.sessionId,
              req.requestedByUserId,
              {
                action: 'status',
                ...(req.renewEndpointId ? { renewEndpointId: req.renewEndpointId } : {}),
              },
              req.proof
            );
          } catch (err) {
            return {
              type: 'session/preview-status_response',
              sessionId: req.sessionId,
              success: false,
              error: 'grant_denied',
              message: formatErrorMessage(err),
            };
          }
        }
        const result = await s.getStatus(
          { ...req, type: 'session/preview-status' },
          { includeLegacyToken: req.proof !== undefined }
        );
        if (result.success && result.connection?.closedReason === 'runtime_lost') {
          const prev = ws.states.get(req.sessionId);
          if (prev?.connection && prev.connection.status !== 'closed') {
            const next: S.SessionPreviewDocState = {
              ...prev,
              connection: result.connection,
            };
            ws.states.set(req.sessionId, next);
            live.delete(JSON.stringify([req.workspaceId, req.sessionId]));
            await callHost('upsert-preview-state', {
              workspaceId: req.workspaceId,
              sessionId: req.sessionId,
              preview: next,
              summary: { previewConnection: sum(result.connection) },
            });
          }
        }
        return result;
      }
      case 'session/preview-create': {
        if (req.proof !== undefined) {
          try {
            await s.authorizeRemoteControl(
              req.sessionId,
              req.requestedByUserId,
              {
                action: 'create',
                target: req.target,
                restart: req.restart ?? false,
              },
              req.proof
            );
          } catch (err) {
            return {
              type: 'session/preview-create_response',
              sessionId: req.sessionId,
              success: false,
              error: 'grant_denied',
              message: formatErrorMessage(err),
            };
          }
        }
        return s.createPreview(
          { ...req, type: 'session/preview-create' },
          { includeLegacyToken: req.proof !== undefined }
        );
      }
      case 'session/preview-revoke': {
        if (req.stopProcess && frame.requireProofForStopProcess && req.proof === undefined) {
          return {
            type: 'session/preview-revoke_response',
            sessionId: req.sessionId,
            success: false,
            error: 'grant_denied',
            message: 'Stopping the preview process requires preview control authorization.',
          };
        }
        if (req.proof !== undefined) {
          try {
            await s.authorizeRemoteControl(
              req.sessionId,
              req.requestedByUserId,
              {
                action: 'revoke',
                ...(req.stopProcess ? { stopProcess: true } : {}),
              },
              req.proof
            );
          } catch (err) {
            return {
              type: 'session/preview-revoke_response',
              sessionId: req.sessionId,
              success: false,
              error: 'grant_denied',
              message: formatErrorMessage(err),
            };
          }
        }
        if (req.stopProcess) {
          ws.revokeOwnedRootPids.set(req.sessionId, frame.ownedRootPids ?? []);
        }
        try {
          const result = await s.revokePreview({ ...req, type: 'session/preview-revoke' });
          if (req.stopProcess && result.connection?.status === 'closed') {
            deleteSessionEndpoints(req.workspaceId, req.sessionId);
          }
          return result;
        } finally {
          ws.revokeOwnedRootPids.delete(req.sessionId);
        }
      }
      case 'session/preview-cleanup': {
        deleteSessionEndpoints(req.workspaceId, req.sessionId);
        live.delete(JSON.stringify([req.workspaceId, req.sessionId]));
        await s.closeSessionPreviewForCleanup(req.sessionId, req.reason ?? 'session_ended');
        return {
          type: 'session/preview-cleanup_response',
          sessionId: req.sessionId,
          success: true,
        };
      }
      case 'session/preview-endpoint-acquire': {
        const result = await s.acquireEndpoint(req);
        if (result.endpoint)
          endpoints.set(result.endpoint.endpointId, {
            workspaceId: req.workspaceId,
            sessionId: req.sessionId,
          });
        return result;
      }
      case 'session/preview-endpoint-release': {
        const result = await s.releaseEndpoint(req);
        endpoints.delete(req.endpointId);
        return result;
      }
      default:
        throw Object.assign(new Error(`Unknown preview method: ${frame.method}`), {
          kind: 'invalid_input',
        });
    }
  }

  let pending = 0;
  let last = Date.now();
  const input = createInterface({ input: inStream });
  input.on('line', (line) => {
    if (!line.trim()) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      rootLogger.warn('Ignoring invalid preview worker input JSON', err);
      return;
    }
    if (
      parsed &&
      typeof parsed === 'object' &&
      (parsed as HostRpcResponse).type === 'host-rpc-response' &&
      typeof (parsed as HostRpcResponse).id === 'string'
    ) {
      const resp = parsed as HostRpcResponse;
      const waiter = pendingHostRpc.get(resp.id);
      if (waiter) {
        clearTimeout(waiter.timer);
        pendingHostRpc.delete(resp.id);
        if (typeof resp.error === 'string' && resp.error.length > 0)
          waiter.reject(new Error(resp.error));
        else waiter.resolve(resp.result);
      }
      return;
    }
    const frame = parsed as Frame;
    pending++;
    void run(frame)
      .then(
        (result) => send({ id: frame.id, result }),
        (err) =>
          send({
            id: frame.id,
            error: {
              kind: classifyWorkerError(err),
              message: formatErrorMessage(err),
            },
          })
      )
      .finally(() => {
        pending--;
        last = Date.now();
      });
  });

  const idleTimer = setInterval(() => {
    if (
      !pending &&
      !endpoints.size &&
      !live.size &&
      !deviceTunnels.size &&
      Date.now() - last > idleTimeoutMs
    ) {
      try {
        send({ type: 'worker-idle-exit' });
      } catch {}
      input.close();
    }
  }, idleCheckIntervalMs);
  idleTimer.unref?.();

  input.on('close', () => {
    shuttingDown = true;
    clearInterval(idleTimer);
    for (const [id, waiter] of pendingHostRpc) {
      clearTimeout(waiter.timer);
      pendingHostRpc.delete(id);
      waiter.reject(new Error('Preview host disconnected'));
    }
    const killTimer = setTimeout(() => exit(1), 5_000);
    killTimer.unref?.();
    const activeDeviceTunnels = [...deviceTunnels.values()];
    deviceTunnels.clear();
    for (const t of activeDeviceTunnels) t.cancel('revoked');
    void Promise.allSettled([
      ...[...workspaces.values()].map((w) => w.service.closeAllActiveTunnelsForCleanup('shutdown')),
      ...activeDeviceTunnels.map((t) => t.closed),
    ]).then(() => {
      clearTimeout(killTimer);
      exit(0);
    });
  });

  return {
    close: () => input.close(),
    runtimeNonce,
  };
}

try {
  const entry = process.argv[1];
  if (entry && realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))) {
    routeLoggerToStderr(rootLogger);
    createRustPreviewWorker();
  }
} catch {}
