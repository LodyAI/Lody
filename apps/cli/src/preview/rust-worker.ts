import { createInterface } from 'node:readline';
import * as S from '@lody/shared';
import { rootLogger, routeLoggerToStderr } from '@/utils/logger';
import { PreviewService } from './preview-service';

routeLoggerToStderr(rootLogger);
type Frame = {
  id: number;
  method: string;
  owner: string;
  activeUser?: string;
  runtimeBaseUrl: string | null;
  preview?: S.SessionPreviewDocState;
  params: S.PreviewCandidateReportRequest & {
    requestedByUserId: string;
    endpointId: string;
    approval: S.PreviewTargetApproval;
  };
};
const send = (value: unknown) => process.stdout.write(JSON.stringify(value) + '\n');
const endpoints = new Set<string>();
const live = new Set<string>();
function workspace({ params: { machineId, workspaceId }, owner, runtimeBaseUrl }: Frame) {
  const states = new Map<S.SessionId, S.SessionPreviewDocState>();
  const rooms = new Map<ReturnType<typeof S.getSessionRoomId>, S.SessionId>();
  const service = new PreviewService({
    machineId,
    workspaceId,
    userId: owner,
    logger: rootLogger,
    runtimeBaseUrl,
    remotePreview: runtimeBaseUrl
      ? {
          verifyControl: async () => {
            throw Error('Unsupported proof');
          },
        }
      : null,
    stopTargetProcess: async () => {
      throw Error('Unsupported process control');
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
          return rooms.has(room) ? { meta: { machineId, userId: owner } } : undefined;
        },
        async upsertDocMeta(room, summary) {
          const sessionId = rooms.get(room)!;
          const preview = states.get(sessionId);
          const key = JSON.stringify([workspaceId, sessionId]);
          const status = preview?.connection?.status;
          if (status === 'active' || status === 'creating') live.add(key);
          else live.delete(key);
          send({ workspaceId, sessionId, preview, summary });
        },
      },
    },
  });
  return { service, states, rooms };
}
const workspaces = new Map<string, ReturnType<typeof workspace>>();
async function run(frame: Frame) {
  const req = frame.params;
  const key = JSON.stringify([req.workspaceId, frame.owner]);
  const ws = workspaces.get(key) ?? workspace(frame);
  workspaces.set(key, ws);
  ws.rooms.set(S.getSessionRoomId(req.sessionId), req.sessionId);
  if (!ws.states.has(req.sessionId) && frame.preview) ws.states.set(req.sessionId, frame.preview);
  const s = ws.service;
  switch (frame.method) {
    case 'session/preview-candidate-report':
      return s.reportCandidate(req, frame.activeUser);
    case 'session/preview-status':
      return s.getStatus({ ...req, type: 'session/preview-status' });
    case 'session/preview-create':
      return s.createPreview({ ...req, type: 'session/preview-create' });
    case 'session/preview-revoke':
      return s.revokePreview({ ...req, type: 'session/preview-revoke', stopProcess: false });
    case 'session/preview-endpoint-acquire': {
      const result = await s.acquireEndpoint(req);
      if (result.endpoint) endpoints.add(result.endpoint.endpointId);
      return result;
    }
    case 'session/preview-endpoint-release': {
      const result = await s.releaseEndpoint(req);
      endpoints.delete(req.endpointId);
      return result;
    }
    default:
      throw Error('Unknown preview method');
  }
}
let pending = 0;
let last = Date.now();
const input = createInterface({ input: process.stdin });
input.on('line', (line) => {
  const frame: Frame = JSON.parse(line);
  pending++;
  void run(frame)
    .then(
      (result) => send({ id: frame.id, result }),
      () => send({ id: frame.id, error: true })
    )
    .finally(() => {
      pending--;
      last = Date.now();
    });
});
setInterval(() => {
  if (!pending && !endpoints.size && !live.size && Date.now() - last > 60000) input.close();
}, 10000).unref();
input.on('close', () => {
  setTimeout(() => process.exit(1), 5000).unref();
  void Promise.allSettled(
    [...workspaces.values()].map((w) => w.service.closeAllActiveTunnelsForCleanup('shutdown'))
  ).then(() => process.exit(0));
});
