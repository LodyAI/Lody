import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  Agent,
  MockAgent,
  getGlobalDispatcher,
  setGlobalDispatcher,
  fetch as directFetch,
} from 'undici';
import { WebSocket, WebSocketServer } from 'ws';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as S from '@lody/shared';
import { createLocalCloudPort } from '@lody/platform';
import { encryptedRuntimeCloudPort } from '@/lib/e2ee/runtime-cloud-port';
import { createLogger } from '@/utils/logger';
import { previewTestLookup } from './preview-test-lookup';
import { PreviewService } from './preview-service';
import { ensureCloudflaredBinary } from './cloudflared-binary';
import { CloudflaredError, startCloudflaredProcess } from './cloudflared-process';
import { verifyPreviewTunnelRoundTrip } from './preview-tunnel-readiness';

vi.mock('./cloudflared-binary', () => ({ ensureCloudflaredBinary: vi.fn() }));
vi.mock('./cloudflared-process', async (orig) => ({
  ...(await orig<typeof import('./cloudflared-process')>()),
  startCloudflaredProcess: vi.fn(),
}));
vi.mock('./preview-tunnel-readiness', async (orig) => ({
  ...(await orig<typeof import('./preview-tunnel-readiness')>()),
  verifyPreviewTunnelRoundTrip: vi.fn(),
}));

const prevDispatcher = getGlobalDispatcher();
const viewerDispatcher = new Agent({ connect: { lookup: previewTestLookup } });
beforeAll(() => setGlobalDispatcher(viewerDispatcher));
afterAll(async () => {
  setGlobalDispatcher(prevDispatcher);
  await viewerDispatcher.close();
});

const machineId = 'machine-preview' as S.MachineId;
const workspaceId = 'workspace-preview' as S.WorkspaceId;
const sessionId = 'session-preview' as S.SessionId;
const userId = 'user-preview';
const logger = createLogger({ level: 'silent', transports: 'console' });
type SvcDeps = ConstructorParameters<typeof PreviewService>[0];

describe('PreviewService Quick Tunnel lifecycle', () => {
  const services: PreviewService[] = [];
  let server: http.Server;
  let port: number;
  let proxyOrigin: string;

  const createReq = (
    overrides: Partial<S.SessionPreviewCreateRequest> = {}
  ): S.SessionPreviewCreateRequest => {
    const target = { protocol: 'http' as const, host: '127.0.0.1', port };
    return {
      type: 'session/preview-create',
      machineId,
      workspaceId,
      sessionId,
      requestedByUserId: userId,
      target,
      approval: {
        source: 'browser_address',
        targetClass: 'loopback',
        target,
        confirmedByUserId: userId,
        confirmedAt: Date.now(),
      },
      ...overrides,
    };
  };
  const proofFor = (s: PreviewService, requestId = randomUUID()): S.PreviewControlProof => ({
    runtimeNonce: s.controlAuthority.runtimeNonce,
    requestId,
    requestToken: 'narrow-signed-proof',
  });

  function setup(opts?: {
    workspace?: S.WorkspaceId;
    remotePreview?: SvcDeps['remotePreview'];
    stopTargetProcess?: SvcDeps['stopTargetProcess'];
    metaOverrides?: Partial<S.SessionMeta>;
    verifySessionAccess?: SvcDeps['verifySessionAccess'];
    now?: () => number;
    logger?: SvcDeps['logger'];
  }) {
    let preview: S.SessionPreviewDocState = {};
    let meta: S.SessionMeta = {
      id: sessionId,
      machineId,
      userId,
      createdAt: '2026-09-21',
      cliType: 'builtin',
      agentType: 'codex',
      ...opts?.metaOverrides,
    };
    const changes: S.SessionPreviewDocState[] = [];
    const sessionDoc = {
      getPreviewState: vi.fn(async () => preview),
      setPreviewState: vi.fn(async (next: S.SessionPreviewDocState) => {
        preview = next;
        changes.push(next);
      }),
    };
    const repo = {
      getDocMeta: vi.fn(async () => ({ meta })),
      upsertDocMeta: async (_r: string, patch: Partial<S.SessionMeta>) =>
        void (meta = { ...meta, ...patch }),
    };
    const remotePreview =
      opts && 'remotePreview' in opts
        ? opts.remotePreview!
        : {
            verifyControl: async ({ intent }: { intent: { requesterUserId: string } }) => ({
              requesterUserId: intent.requesterUserId,
              expiresAt: Date.now() + 120_000,
            }),
          };
    const service = new PreviewService({
      logger: opts?.logger ?? logger,
      machineId,
      workspaceId: opts?.workspace ?? workspaceId,
      userId,
      now: opts?.now ?? (() => Date.now()),
      runtimeBaseUrl: 'https://runtime.example.test',
      remotePreview,
      verifySessionAccess: opts?.verifySessionAccess,
      stopTargetProcess: opts?.stopTargetProcess,
      workspaceDocument: { getOrCreateSessionDoc: async () => sessionDoc, repo },
    });
    services.push(service);
    return { service, changes, sessionDoc, repo, state: () => preview, meta: () => meta };
  }

  beforeEach(async () => {
    vi.mocked(ensureCloudflaredBinary).mockResolvedValue('/synthetic/cloudflared');
    vi.mocked(startCloudflaredProcess).mockImplementation(async (options) => {
      proxyOrigin = options.proxyOrigin;
      const exited = Promise.withResolvers<CloudflaredError | null>();
      return {
        origin: 'https://synthetic-preview.trycloudflare.com',
        registered: Promise.resolve(),
        closed: exited.promise,
        stop: async () => exited.resolve(null),
      };
    });
    vi.mocked(verifyPreviewTunnelRoundTrip).mockImplementation(async ({ publicUrl }) => {
      const u = new URL(publicUrl);
      const res = await fetch(`${proxyOrigin}${u.pathname}${u.search}`, {
        headers: { 'x-lody-preview-probe': '1' },
      });
      expect(res.headers.get('x-lody-preview-proxy')).toBe('1');
      expect(await res.text()).toBe('development server');
    });
    server = http.createServer((_q, res) => res.end('development server'));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as import('node:net').AddressInfo).port;
  });

  afterEach(async () => {
    await Promise.all(
      services.splice(0).map((s) => s.closeAllActiveTunnelsForCleanup('test cleanup'))
    );
    server.closeAllConnections();
    await new Promise<void>((r, j) => server.close((e) => (e ? j(e) : r())));
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it('enforces single-use requestId, runtimeNonce, identity/expiry, and CLI-resolved localProjectId', async () => {
    const gate = Promise.withResolvers<{ requesterUserId: string; expiresAt: number }>();
    const verifyControl = vi.fn(() => gate.promise);
    const { service } = setup({
      remotePreview: { verifyControl },
      now: () => 1_000,
      metaOverrides: {
        project: { kind: 'local', machineId, localProjectId: 'resolved-proj' as S.LocalProjectId },
      },
    });
    const proof = proofFor(service);
    const op = { action: 'status' as const, renewEndpointId: 'ep' };
    const race = Promise.allSettled([
      service.authorizeRemoteControl(sessionId, userId, op, proof),
      service.authorizeRemoteControl(sessionId, userId, op, proof),
    ]);
    gate.resolve({ requesterUserId: userId, expiresAt: 2_000 });
    expect((await race).map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(verifyControl).toHaveBeenCalledWith(
      expect.objectContaining({ localProjectId: 'resolved-proj' })
    );
    await expect(service.authorizeRemoteControl(sessionId, userId, op, proof)).rejects.toThrow(
      'already used'
    );

    const restarted = setup({ remotePreview: { verifyControl }, now: () => 1_000 }).service;
    await expect(restarted.authorizeRemoteControl(sessionId, userId, op, proof)).rejects.toThrow(
      'runtime changed'
    );

    verifyControl.mockResolvedValueOnce({ requesterUserId: 'other', expiresAt: 2_000 });
    await expect(
      service.authorizeRemoteControl(sessionId, userId, op, proofFor(service))
    ).rejects.toThrow('identity or expiry');
    verifyControl.mockResolvedValueOnce({ requesterUserId: userId, expiresAt: 1_000 });
    await expect(
      service.authorizeRemoteControl(sessionId, userId, op, proofFor(service))
    ).rejects.toThrow('identity or expiry');
    verifyControl.mockRejectedValueOnce(new Error('Invalid signature'));
    await expect(
      service.authorizeRemoteControl(sessionId, userId, op, proofFor(service))
    ).rejects.toThrow('Invalid signature');

    const localOnly = setup({ remotePreview: null }).service;
    await expect(
      localOnly.authorizeRemoteControl(sessionId, userId, op, proofFor(localOnly))
    ).rejects.toThrow('unavailable');
  });

  it('opens an encrypted workspace preview while keeping cloud control proofs closed', async () => {
    const port = encryptedRuntimeCloudPort(
      createLocalCloudPort({ identity: { userId }, workspaces: [] })
    );
    const { service } = setup({ remotePreview: port.remotePreview });
    const res = await service.createPreview(createReq());
    expect(res).toMatchObject({ success: true, connection: { status: 'active' } });
    expect(
      await (await fetch(proxyOrigin + new URL(res.connection?.publicUrl ?? '').search)).text()
    ).toBe('development server');
    await expect(
      service.authorizeRemoteControl(sessionId, userId, 'status', proofFor(service))
    ).rejects.toThrow('Remote preview authorization is unavailable.');
  });

  it('coalesces reported preparation in background and joins Browser clicks', async () => {
    const dl = Promise.withResolvers<void>();
    const done = Promise.withResolvers<string>();
    vi.mocked(ensureCloudflaredBinary).mockImplementationOnce(
      async () => (dl.resolve(), done.promise)
    );
    const { service, state, changes } = setup();
    const req = createReq();
    const rep = { ...req, type: 'session/preview-candidate-report' as const };
    expect((await service.reportCandidate(rep, userId)).success).toBe(true);
    await dl.promise;
    const preparing = state().connection;
    expect(preparing?.status).toBe('creating');
    expect((await service.reportCandidate(rep, userId)).success).toBe(true);
    const opened = service.createPreview(req);
    done.resolve('/synthetic/cloudflared');
    expect(await opened).toMatchObject({
      success: true,
      connection: { status: 'active', endpointId: preparing?.endpointId },
    });
    expect(
      changes
        .filter((c) => c.connection?.status === 'creating')
        .every((c) => c.connection?.endpointId === preparing?.endpointId)
    ).toBe(true);
  });

  it.each(['download', 'readiness', 'manual-readiness'] as const)(
    'revokes pending %s without publishing a late active endpoint',
    async (phase) => {
      const entered = Promise.withResolvers<AbortSignal>();
      const block = (sig?: AbortSignal) => {
        entered.resolve(sig!);
        return new Promise<never>((_r, rej) =>
          sig?.aborted
            ? rej(sig.reason)
            : sig?.addEventListener('abort', () => rej(sig.reason), { once: true })
        );
      };
      if (phase === 'download')
        vi.mocked(ensureCloudflaredBinary).mockImplementationOnce(
          async ({ signal }) => (await block(signal), '')
        );
      else
        vi.mocked(verifyPreviewTunnelRoundTrip).mockImplementationOnce(({ signal }) =>
          block(signal)
        );
      const { service, state, changes } = setup();
      const req = createReq();
      if (phase !== 'manual-readiness')
        await service.reportCandidate({ ...req, type: 'session/preview-candidate-report' }, userId);
      const opening = phase === 'manual-readiness' ? service.createPreview(req) : undefined;
      const signal = await entered.promise;
      const joined = opening ?? service.createPreview(req);
      expect(
        (await service.revokePreview({ ...req, type: 'session/preview-revoke' })).success
      ).toBe(true);
      expect(signal.aborted).toBe(true);
      expect((await joined).success).toBe(false);
      expect(state().connection?.closedReason).toBe('revoked');
      expect(changes.some((c) => c.connection?.status === 'active')).toBe(false);
      if (phase !== 'download') await expect(fetch(proxyOrigin)).rejects.toThrow();
    }
  );

  it('cancels queued preparation and invalidates in-flight/stale reports during cleanup and replacement', async () => {
    const entered = Promise.withResolvers<void>();
    vi.mocked(ensureCloudflaredBinary).mockImplementationOnce(async ({ signal }) => {
      entered.resolve();
      return new Promise<string>((_r, rej) =>
        signal?.addEventListener('abort', () => rej(signal.reason), { once: true })
      );
    });
    const q = setup();
    const req = createReq();
    const rep = { ...req, type: 'session/preview-candidate-report' as const };
    const manual = q.service.createPreview(req);
    await entered.promise;
    await q.service.reportCandidate(rep, userId);
    await q.service.closeAllActiveTunnelsForCleanup('queued cleanup');
    expect((await manual).success).toBe(false);
    expect(q.state().connection?.closedReason).toBe('session_ended');
    expect(new Set(q.changes.map((c) => c.connection?.endpointId).filter(Boolean)).size).toBe(1);

    const metaIn = Promise.withResolvers<void>();
    const metaGo = Promise.withResolvers<void>();
    const r = setup();
    r.repo.getDocMeta.mockImplementationOnce(
      async () => (metaIn.resolve(), await metaGo.promise, { meta: r.meta() })
    );
    const pendingReport = r.service.reportCandidate(rep, userId);
    await metaIn.promise;
    await r.service.closeAllActiveTunnelsForCleanup('cleanup during validation');
    metaGo.resolve();
    await pendingReport;
    expect(r.changes).toEqual([]);

    const readIn = Promise.withResolvers<void>();
    const readGo = Promise.withResolvers<void>();
    const g = setup();
    g.sessionDoc.getPreviewState
      .mockImplementationOnce(async () => g.state())
      .mockImplementationOnce(async () => (readIn.resolve(), await readGo.promise, g.state()));
    const oldRep = g.service.reportCandidate({ ...rep, target: { ...req.target, path: '/old' } });
    await readIn.promise;
    const newRep = g.service.reportCandidate({ ...rep, target: { ...req.target, path: '/new' } });
    readGo.resolve();
    const [, current] = await Promise.all([oldRep, newRep]);
    expect(g.changes).toEqual([{ candidate: current.candidate }]);

    // Unconfirmed / invalid createPreview must fail fast without waiting for slow background report preparation.
    const bgDownloadStarted = Promise.withResolvers<AbortSignal | undefined>();
    vi.mocked(ensureCloudflaredBinary).mockImplementationOnce(async ({ signal }) => {
      bgDownloadStarted.resolve(signal);
      return new Promise<string>((_resolve, reject) =>
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
      );
    });
    const slowBg = setup();
    const bgReport = await slowBg.service.reportCandidate(
      { ...req, type: 'session/preview-candidate-report' },
      userId
    );
    expect(bgReport.success).toBe(true);
    const bgSignal = await bgDownloadStarted.promise;
    expect(bgSignal?.aborted).toBe(false);
    const fastReject = await slowBg.service.createPreview({
      ...req,
      approval: undefined as unknown as S.PreviewTargetApproval,
    });
    expect(fastReject).toMatchObject({
      success: false,
      error: 'user_confirmation_required',
    });
    const wrongTargetReject = await slowBg.service.createPreview({
      ...req,
      approval: { ...req.approval, target: { ...req.target, port: port + 1 } },
    });
    expect(wrongTargetReject).toMatchObject({
      success: false,
      error: 'target_changed',
    });
    expect(bgSignal?.aborted).toBe(false);
    expect(
      (await slowBg.service.revokePreview({ ...req, type: 'session/preview-revoke' })).success
    ).toBe(true);
    expect(bgSignal?.aborted).toBe(true);
  });

  it('shares machine slot limit across workspaces and releases slots on revoke and failed creation', async () => {
    const owners = [];
    for (let i = 0; i < S.DEFAULT_PREVIEW_MAX_ACTIVE_TUNNELS_PER_MACHINE; i++) {
      const ws = `workspace-slot-${i}` as S.WorkspaceId;
      const o = setup({ workspace: ws });
      const r = createReq({ workspaceId: ws });
      expect((await o.service.createPreview(r)).success).toBe(true);
      owners.push({ ...o, r });
    }
    const extraWs = 'workspace-slot-extra' as S.WorkspaceId;
    const extra = setup({ workspace: extraWs });
    const extraReq = createReq({ workspaceId: extraWs });
    expect((await extra.service.createPreview(extraReq)).error).toBe('resource_limit_exceeded');
    await owners[0]!.service.revokePreview({ ...owners[0]!.r, type: 'session/preview-revoke' });
    vi.mocked(ensureCloudflaredBinary).mockRejectedValueOnce(new Error('Download unavailable'));
    const failed = await extra.service.createPreview(extraReq);
    expect(failed).toMatchObject({
      error: 'tunnel_creation_failed',
      connection: {
        status: 'failed',
        error: { stage: 'connect', errorCode: 'tunnel_creation_failed', retryable: true },
      },
    });
    expect(extra.state().connection).toEqual(failed.connection);
    expect((await extra.service.createPreview(extraReq)).success).toBe(true);
    expect(await (await fetch(`http://127.0.0.1:${port}`)).text()).toBe('development server');
  });

  it('creates tokenless tunnels, preserves local proxy on normal revoke, stops target only on stopProcess, and validates targets', async () => {
    const stopTargetProcess = vi.fn(async () => {});
    const { service, state, meta } = setup({ stopTargetProcess });
    const req = createReq();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000.5);
    const reported = await service.reportCandidate({
      ...req,
      type: 'session/preview-candidate-report',
    });
    nowSpy.mockRestore();
    expect(reported.candidate?.updatedAt).toBe(1_800_000_000_001);
    expect(Object.keys(meta().previewCandidate ?? {}).sort()).toEqual(['status', 'updatedAt']);
    expect(S.LocalSessionControlResponseSchema.safeParse(reported).success).toBe(true);

    const local = await service.acquireEndpoint(req);
    const remote = await service.createPreview(req);
    expect(remote.success).toBe(true);
    expect(
      new URL(remote.connection?.publicUrl ?? '').searchParams.get(
        S.PREVIEW_ACCESS_TOKEN_QUERY_PARAM
      )
    ).toBeNull();
    expect(S.LocalSessionControlResponseSchema.safeParse(remote).success).toBe(true);

    // Reject stale consent, changed origin, unsafe hosts, and unauthorized revoke without altering active state.
    const active = state().connection;
    expect(
      (await service.createPreview({ ...req, approval: { ...req.approval, confirmedAt: 0 } })).error
    ).toBe('user_confirmation_required');
    expect(
      (await service.createPreview({ ...req, target: { ...req.target, port: port + 1 } })).error
    ).toBe('target_changed');
    for (const host of ['192.168.1.1', 'service.localhost', 'example.com'])
      expect(
        (await service.createPreview({ ...req, target: { ...req.target, host } })).success
      ).toBe(false);
    expect(
      (
        await service.revokePreview({
          ...req,
          type: 'session/preview-revoke',
          requestedByUserId: 'other',
        })
      ).error
    ).toBe('grant_denied');
    expect(state().connection).toEqual(active);

    expect((await service.revokePreview({ ...req, type: 'session/preview-revoke' })).success).toBe(
      true
    );
    expect(stopTargetProcess).not.toHaveBeenCalled();
    await expect(fetch(proxyOrigin)).rejects.toThrow();
    expect(await (await fetch(local.endpoint?.viewerUrl ?? '')).text()).toBe('development server');

    expect(
      (await service.revokePreview({ ...req, type: 'session/preview-revoke', stopProcess: true }))
        .success
    ).toBe(true);
    expect(state().connection?.status).toBe('closed');
    expect(stopTargetProcess).toHaveBeenCalledWith(
      expect.objectContaining({ protocol: 'http', host: '127.0.0.1', port }),
      sessionId
    );
    await expect(fetch(local.endpoint?.viewerUrl ?? '')).rejects.toThrow();
  });

  it('observes status without extending, renews matching endpoint for authorized callers, permits restart, and expires', async () => {
    let now = 1_800_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const { service, changes } = setup();
    const req = createReq();
    const created = await service.createPreview(req);
    const verifyCount = vi.mocked(verifyPreviewTunnelRoundTrip).mock.calls.length;
    const statusReq = { ...req, type: 'session/preview-status' as const };
    const first = await service.getStatus(statusReq);
    expect(first.expiresAt).toBe(now + S.DEFAULT_PREVIEW_IDLE_TIMEOUT_MS);
    expect(vi.mocked(verifyPreviewTunnelRoundTrip).mock.calls.length).toBe(verifyCount);

    const writes = changes.length;
    now += 30 * 60_000;
    expect((await service.getStatus(statusReq)).expiresAt).toBe(first.expiresAt);
    expect((await service.getStatus({ ...statusReq, renewEndpointId: 'wrong' })).expiresAt).toBe(
      first.expiresAt
    );
    expect(
      (
        await service.getStatus({
          ...statusReq,
          requestedByUserId: 'outsider',
          renewEndpointId: created.connection?.endpointId,
        })
      ).success
    ).toBe(false);
    expect(
      (await service.getStatus({ ...statusReq, renewEndpointId: created.connection?.endpointId }))
        .expiresAt
    ).toBe(now + S.DEFAULT_PREVIEW_IDLE_TIMEOUT_MS);
    expect(changes).toHaveLength(writes);

    const restarted = await service.createPreview({ ...req, restart: true });
    expect(restarted.connection?.endpointId).not.toBe(created.connection?.endpointId);
    now += S.DEFAULT_PREVIEW_IDLE_TIMEOUT_MS;
    const expired = await service.getStatus({
      ...statusReq,
      renewEndpointId: restarted.connection?.endpointId,
    });
    expect(expired.connection).toMatchObject({
      status: 'closed',
      closedReason: 'idle_timeout',
      publicUrl: undefined,
    });
    await expect(fetch(proxyOrigin)).rejects.toThrow();
  });

  it('enforces team member access, localProjectId, skipAccessCheck, and stopProcess authorization', async () => {
    const stopTargetProcess = vi.fn(async () => {});
    const allowed = new Set(['teammate-1', 'e2ee-member:aa']);
    const verifySessionAccess = vi.fn(async ({ requesterUserId }: { requesterUserId: string }) => ({
      allowed: allowed.has(requesterUserId),
      ...(!allowed.has(requesterUserId) && { message: 'Project not shared.' }),
    }));
    const { service, state } = setup({
      stopTargetProcess,
      verifySessionAccess,
      metaOverrides: {
        project: { kind: 'local', machineId, localProjectId: 'proj-shared' as S.LocalProjectId },
      },
    });
    const req = createReq({
      requestedByUserId: 'teammate-1',
      approval: {
        source: 'browser_address',
        targetClass: 'loopback',
        target: { protocol: 'http', host: '127.0.0.1', port },
        confirmedByUserId: 'teammate-1',
        confirmedAt: Date.now(),
      },
    });
    await service.authorizeRemoteControl(
      sessionId,
      'teammate-1',
      { action: 'create', target: req.target, restart: false },
      proofFor(service)
    );
    expect(verifySessionAccess).toHaveBeenCalledWith({
      sessionId,
      requesterUserId: 'teammate-1',
      localProjectId: 'proj-shared',
    });
    expect((await service.createPreview(req)).connection).toMatchObject({
      status: 'active',
      approvedByUserId: 'teammate-1',
    });
    expect(
      (
        await service.getStatus(
          { ...req, type: 'session/preview-status', requestedByUserId: 'acct' },
          { accessRequesterUserId: 'e2ee-member:aa' }
        )
      ).success
    ).toBe(true);
    await expect(
      service.authorizeRemoteControl(sessionId, 'outsider', { action: 'status' }, proofFor(service))
    ).rejects.toThrow('Project not shared.');
    expect(
      (
        await service.getStatus({
          ...req,
          type: 'session/preview-status',
          requestedByUserId: 'outsider',
        })
      ).error
    ).toBe('grant_denied');
    expect(
      (
        await service.revokePreview(
          {
            ...req,
            type: 'session/preview-revoke',
            requestedByUserId: 'outsider',
            stopProcess: true,
          },
          { skipAccessCheck: true }
        )
      ).error
    ).toBe('grant_denied');
    expect(stopTargetProcess).not.toHaveBeenCalled();
    expect(
      (
        await service.revokePreview(
          { ...req, type: 'session/preview-revoke', requestedByUserId: 'outsider' },
          { skipAccessCheck: true }
        )
      ).success
    ).toBe(true);
    expect(state().connection?.status).toBe('closed');
  });

  it('returns compatibility __lody_preview_token only to legacy callers while keeping doc state and v2 responses tokenless', async () => {
    const seenUrls: string[] = [];
    await new Promise<void>((r) => server.close(() => r()));
    server = http.createServer((req, res) => {
      seenUrls.push(req.url ?? '');
      res.writeHead(200, { 'content-type': 'text/plain' }).end('development server');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    port = (server.address() as import('node:net').AddressInfo).port;

    const { service, state } = setup();
    const req = createReq();
    const legacyCreated = await service.createPreview(req, {
      skipAccessCheck: true,
      includeLegacyToken: true,
    });
    expect(legacyCreated.success).toBe(true);
    const endpointId = legacyCreated.connection?.endpointId;
    expect(endpointId).toBeTruthy();

    const legacyUrl = new URL(legacyCreated.connection?.publicUrl ?? '');
    expect(legacyUrl.searchParams.get(S.PREVIEW_ACCESS_TOKEN_QUERY_PARAM)).toBe(endpointId);

    // Persisted Session doc connection stays tokenless.
    const storedUrl = new URL(state().connection?.publicUrl ?? '');
    expect(storedUrl.searchParams.get(S.PREVIEW_ACCESS_TOKEN_QUERY_PARAM)).toBeNull();

    // v2 reuse & status stay tokenless; legacy reuse & status return the same compat token.
    const v2Reused = await service.createPreview(req, { skipAccessCheck: true });
    expect(
      new URL(v2Reused.connection?.publicUrl ?? '').searchParams.get(
        S.PREVIEW_ACCESS_TOKEN_QUERY_PARAM
      )
    ).toBeNull();
    const legacyReused = await service.createPreview(req, {
      skipAccessCheck: true,
      includeLegacyToken: true,
    });
    expect(legacyReused.connection?.publicUrl).toBe(legacyCreated.connection?.publicUrl);

    const statusReq = { ...req, type: 'session/preview-status' as const };
    const v2Status = await service.getStatus(statusReq, { skipAccessCheck: true });
    expect(
      new URL(v2Status.connection?.publicUrl ?? '').searchParams.get(
        S.PREVIEW_ACCESS_TOKEN_QUERY_PARAM
      )
    ).toBeNull();
    const legacyStatus = await service.getStatus(statusReq, {
      skipAccessCheck: true,
      includeLegacyToken: true,
    });
    expect(legacyStatus.connection?.publicUrl).toBe(legacyCreated.connection?.publicUrl);

    // Real proxy accepts the legacy-decorated URL and strips __lody_preview_token before upstream.
    const proxied = await fetch(`${proxyOrigin}/app${legacyUrl.search}&tab=1`);
    expect(proxied.status).toBe(200);
    expect(await proxied.text()).toBe('development server');
    expect(seenUrls.at(-1)).toBe('/app?tab=1');
  });

  it.each(['127.0.0.1', '::1'] as const)(
    'pins localhost HTTP and WS to probed %s without global transport',
    async (address) => {
      await new Promise<void>((r) => server.close(() => r()));
      server = http.createServer((req, res) =>
        res
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ host: req.headers.host, address: req.socket.localAddress }))
      );
      server.listen(0, address);
      await once(server, 'listening');
      port = (server.address() as import('node:net').AddressInfo).port;
      const wss = new WebSocketServer({ server });
      wss.on('connection', (c, req) =>
        c.on('message', () =>
          c.send(JSON.stringify({ host: req.headers.host, address: req.socket.localAddress }))
        )
      );
      const prev = getGlobalDispatcher();
      const blocked = new MockAgent();
      blocked.disableNetConnect();
      const viewer = new Agent({ connect: { lookup: previewTestLookup } });
      let ws: WebSocket | undefined;
      const { service } = setup();
      try {
        setGlobalDispatcher(blocked);
        const acq = await service.acquireEndpoint({
          ...createReq(),
          target: { protocol: 'http', host: 'localhost', port },
        });
        expect(acq.success).toBe(true);
        const u = new URL(acq.endpoint?.viewerUrl ?? '');
        expect(await (await directFetch(u, { dispatcher: viewer })).json()).toEqual({
          host: `localhost:${port}`,
          address,
        });
        u.protocol = 'ws:';
        ws = new WebSocket(u, { lookup: previewTestLookup });
        await once(ws, 'open');
        const msg = once(ws, 'message');
        ws.send('ping');
        expect(JSON.parse(String((await msg)[0]))).toEqual({ host: `localhost:${port}`, address });
        const closed = once(ws, 'close');
        await service.closeAllActiveTunnelsForCleanup('test cleanup');
        await closed;
        await expect(
          directFetch(acq.endpoint?.viewerUrl ?? '', { dispatcher: viewer })
        ).rejects.toThrow();
      } finally {
        setGlobalDispatcher(prev);
        ws?.terminate();
        for (const c of wss.clients) c.terminate();
        wss.close();
        await Promise.all([blocked.close(), viewer.destroy()]);
      }
    }
  );

  it('logs warning diagnostics when tunnel creation fails or disconnects unexpectedly', async () => {
    const warnings: string[] = [];
    const testLogger = {
      ...logger,
      warn: (msg: string) => {
        warnings.push(msg);
      },
    } as SvcDeps['logger'];

    vi.mocked(startCloudflaredProcess).mockRejectedValueOnce(
      new CloudflaredError(
        'connection',
        'cloudflared exited (1): quick tunnel provisioning failed with status 429'
      )
    );
    const failed = setup({ logger: testLogger });
    const res = await failed.service.createPreview(createReq());
    expect(res.success).toBe(false);
    expect(
      warnings.some((w) => w.includes('status 429') && w.includes(`http://127.0.0.1:${port}`))
    ).toBe(true);

    const exited = Promise.withResolvers<CloudflaredError | null>();
    vi.mocked(startCloudflaredProcess).mockImplementationOnce(async (options) => {
      proxyOrigin = options.proxyOrigin;
      return {
        origin: 'https://synthetic-preview.trycloudflare.com',
        registered: Promise.resolve(),
        closed: exited.promise,
        stop: async () => exited.resolve(null),
      };
    });
    const live = setup({ logger: testLogger });
    expect((await live.service.createPreview(createReq())).success).toBe(true);
    exited.resolve(new CloudflaredError('connection', 'cloudflared exited (1): edge unavailable'));
    await vi.waitFor(() => {
      expect(
        warnings.some((w) =>
          w.includes('Preview disconnected: cloudflared exited (1): edge unavailable')
        )
      ).toBe(true);
    });
  });
});
