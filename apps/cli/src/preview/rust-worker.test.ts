import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { Agent, getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import { WebSocket, WebSocketServer } from 'ws';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as S from '@lody/shared';
import { ensureCloudflaredBinary } from './cloudflared-binary';
import { CloudflaredError, startCloudflaredProcess } from './cloudflared-process';
import { previewTestLookup } from './preview-test-lookup';
import { verifyPreviewTunnelRoundTrip } from './preview-tunnel-readiness';
import { createRustPreviewWorker } from './rust-worker';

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

const machineId = 'machine-rust-worker' as S.MachineId;
const workspaceId = 'workspace-rust-worker' as S.WorkspaceId;
const sessionId = 'session-rust-worker' as S.SessionId;
const ownerId = 'user-owner';
const teammateId = 'user-teammate';

type WorkerHarness = ReturnType<typeof startWorkerHarness>;

function startWorkerHarness(opts?: {
  idleTimeoutMs?: number;
  idleCheckIntervalMs?: number;
  hostHandler?: (method: string, params: Record<string, unknown>) => Promise<unknown> | unknown;
  onExit?: (code: number) => void;
}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const hostCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const pendingFrames = new Map<
    number,
    { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }
  >();
  const notices: Array<Record<string, unknown>> = [];

  const rl = createInterface({ input: output });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line) as Record<string, unknown>;
    if (msg.type === 'host-rpc') {
      const id = String(msg.id);
      const method = String(msg.method);
      const params = (msg.params ?? {}) as Record<string, unknown>;
      hostCalls.push({ method, params });
      Promise.resolve()
        .then(() => (opts?.hostHandler ? opts.hostHandler(method, params) : { ok: true }))
        .then((result) => {
          input.write(JSON.stringify({ type: 'host-rpc-response', id, result }) + '\n');
        })
        .catch((err: unknown) => {
          input.write(
            JSON.stringify({
              type: 'host-rpc-response',
              id,
              error: err instanceof Error ? err.message : String(err),
            }) + '\n'
          );
        });
      return;
    }
    if (typeof msg.id === 'number') {
      const waiter = pendingFrames.get(msg.id);
      if (waiter) {
        pendingFrames.delete(msg.id);
        waiter.resolve(msg);
      }
      return;
    }
    notices.push(msg);
  });

  const worker = createRustPreviewWorker({
    input,
    output,
    idleTimeoutMs: opts?.idleTimeoutMs ?? 60_000,
    idleCheckIntervalMs: opts?.idleCheckIntervalMs ?? 10_000,
    onExit: opts?.onExit ?? (() => {}),
  });

  let nextId = 1;
  const call = (frame: Record<string, unknown>) => {
    const id = nextId++;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingFrames.delete(id);
        reject(new Error(`Worker frame ${String(frame.method)} (id=${id}) timed out`));
      }, 3_000);
      timer.unref?.();
      pendingFrames.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      input.write(JSON.stringify({ id, ...frame }) + '\n');
    });
  };

  return {
    worker,
    call,
    hostCalls,
    notices,
    close: () => {
      worker.close();
      rl.close();
      input.end();
    },
  };
}

describe('createRustPreviewWorker', () => {
  const harnesses: WorkerHarness[] = [];
  let targetServer: http.Server;
  let targetWss: WebSocketServer;
  let targetPort: number;
  let proxyOrigin: string;
  let lastSeenOrigin: string | undefined;

  beforeEach(async () => {
    lastSeenOrigin = undefined;
    targetServer = http.createServer((req, res) => {
      lastSeenOrigin = req.headers.origin;
      res.setHeader('content-type', 'text/plain');
      res.end('development server');
    });
    targetWss = new WebSocketServer({ server: targetServer });
    targetWss.on('connection', (ws) => {
      ws.on('message', (msg) => ws.send(`echo:${msg.toString()}`));
    });
    targetServer.listen(0, '127.0.0.1');
    await once(targetServer, 'listening');
    const addr = targetServer.address();
    targetPort = typeof addr === 'object' && addr ? addr.port : 0;

    vi.mocked(ensureCloudflaredBinary).mockResolvedValue('/synthetic/cloudflared');
    vi.mocked(startCloudflaredProcess).mockImplementation(async (options) => {
      proxyOrigin = options.proxyOrigin;
      const exited = Promise.withResolvers<CloudflaredError | null>();
      return {
        origin: 'https://synthetic-worker-preview.trycloudflare.com',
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
  });

  afterEach(async () => {
    while (harnesses.length > 0) harnesses.pop()!.close();
    await Promise.all(
      [...targetWss.clients].map(
        (c) =>
          new Promise<void>((resolve) => {
            c.once('close', () => resolve());
            c.terminate();
          })
      )
    );
    targetWss.close();
    targetServer.closeAllConnections();
    targetServer.close();
  });

  const target = () => ({ protocol: 'http' as const, host: '127.0.0.1', port: targetPort });
  const approvalFor = (userId: string) => ({
    source: 'browser_address' as const,
    targetClass: 'loopback' as const,
    target: target(),
    confirmedByUserId: userId,
    confirmedAt: Date.now(),
  });

  it('handles machine/preview-control, creates preview with host-rpc state writeback, and proxies HTTP + WS', async () => {
    const upsertSnapshots: Array<Record<string, unknown>> = [];
    const h = startWorkerHarness({
      hostHandler: (method, params) => {
        if (method === 'upsert-preview-state') {
          upsertSnapshots.push(params);
          return { ok: true };
        }
        throw new Error(`Unexpected host method: ${method}`);
      },
    });
    harnesses.push(h);

    const ctrl = await h.call({
      method: 'machine/preview-control',
      machineId,
      owner: ownerId,
      runtimeBaseUrl: 'https://runtime.example.test',
      params: { machineId },
    });
    expect(ctrl.error).toBeUndefined();
    expect(ctrl.result).toMatchObject({
      type: 'machine/preview-control_response',
      machineId,
      success: true,
      runtimeNonce: h.worker.runtimeNonce,
    });

    const created = await h.call({
      method: 'session/preview-create',
      owner: ownerId,
      runtimeBaseUrl: 'https://runtime.example.test',
      localProjectId: 'proj-local-1',
      params: {
        type: 'session/preview-create',
        machineId,
        workspaceId,
        sessionId,
        requestedByUserId: ownerId,
        target: target(),
        approval: approvalFor(ownerId),
      },
    });
    expect(created.error).toBeUndefined();
    const res = created.result as S.SessionPreviewCreateResponse;
    expect(res.success).toBe(true);
    expect(res.connection?.status).toBe('active');
    expect(res.connection?.publicUrl).toContain(
      'https://synthetic-worker-preview.trycloudflare.com'
    );
    expect(
      upsertSnapshots.map((s) => (s.preview as S.SessionPreviewDocState)?.connection?.status)
    ).toEqual(['creating', 'active']);

    // Exercise real HTTP forwarding through the LocalPreviewProxy + viewer Origin rewriting.
    const u = new URL(res.connection!.publicUrl!);
    const httpRes = await fetch(`${proxyOrigin}${u.pathname}${u.search}`, {
      headers: { origin: 'https://synthetic-worker-preview.trycloudflare.com' },
    });
    expect(httpRes.status).toBe(200);
    expect(await httpRes.text()).toBe('development server');
    expect(lastSeenOrigin).toBe(`http://127.0.0.1:${targetPort}`);

    // Tokenless v2 responses omit __lody_preview_token and forward HTTP & WebSocket directly.
    expect(u.searchParams.get(S.PREVIEW_ACCESS_TOKEN_QUERY_PARAM)).toBeNull();
    const wsUrl = proxyOrigin.replace(/^http:/, 'ws:');
    const ws = new WebSocket(`${wsUrl}/ws`, {
      headers: {
        origin: 'https://synthetic-worker-preview.trycloudflare.com',
      },
    });
    const echo = await new Promise<string>((resolve, reject) => {
      ws.once('error', reject);
      ws.once('open', () => ws.send('hello-rust-worker'));
      ws.once('message', (data) => resolve(data.toString()));
    });
    expect(echo).toBe('echo:hello-rust-worker');
    ws.close();

    // Non-proof revoke preserves link/process and closes tunnel cleanly.
    const revoked = await h.call({
      method: 'session/preview-revoke',
      owner: ownerId,
      runtimeBaseUrl: 'https://runtime.example.test',
      params: {
        type: 'session/preview-revoke',
        machineId,
        workspaceId,
        sessionId,
        requestedByUserId: ownerId,
        reason: 'user_revoked',
      },
    });
    expect((revoked.result as S.SessionPreviewRevokeResponse).connection?.status).toBe('closed');
    expect((upsertSnapshots.at(-1)?.preview as S.SessionPreviewDocState)?.connection?.status).toBe(
      'closed'
    );
  });

  it('authorizes teammates via verify-session-access with localProjectId and verifies control proofs', async () => {
    const accessRequests: Array<Record<string, unknown>> = [];
    const verifyControlRequests: Array<Record<string, unknown>> = [];
    let allowMember = false;
    let acceptProof = false;

    const h = startWorkerHarness({
      hostHandler: (method, params) => {
        if (method === 'upsert-preview-state') return { ok: true };
        if (method === 'verify-session-access') {
          accessRequests.push(params);
          return allowMember
            ? { allowed: true }
            : { allowed: false, message: 'Workspace access denied by mock control backend' };
        }
        if (method === 'verify-control') {
          verifyControlRequests.push(params);
          if (!acceptProof) throw new Error('Invalid preview control proof');
          return {
            requesterUserId: (params.intent as Record<string, unknown>)?.requesterUserId,
            expiresAt: Date.now() + 60_000,
          };
        }
        throw new Error(`Unexpected host method: ${method}`);
      },
    });
    harnesses.push(h);

    // Denied teammate create fails with grant_denied and propagates localProjectId.
    const denied = await h.call({
      method: 'session/preview-create',
      owner: ownerId,
      runtimeBaseUrl: 'https://runtime.example.test',
      localProjectId: 'proj-shared-42',
      params: {
        type: 'session/preview-create',
        machineId,
        workspaceId,
        sessionId,
        requestedByUserId: teammateId,
        target: target(),
        approval: approvalFor(teammateId),
      },
    });
    expect(denied.result).toMatchObject({
      success: false,
      error: 'grant_denied',
    });
    expect(accessRequests[0]).toMatchObject({
      workspaceId,
      sessionId,
      requesterUserId: teammateId,
      localProjectId: 'proj-shared-42',
    });

    // Allowed teammate can create directly without proof (previewControl v2 ordinary create).
    allowMember = true;
    const created = await h.call({
      method: 'session/preview-create',
      owner: ownerId,
      runtimeBaseUrl: 'https://runtime.example.test',
      localProjectId: 'proj-shared-42',
      params: {
        type: 'session/preview-create',
        machineId,
        workspaceId,
        sessionId,
        requestedByUserId: teammateId,
        target: target(),
        approval: approvalFor(teammateId),
      },
    });
    const endpointId = (created.result as S.SessionPreviewCreateResponse).connection?.endpointId;
    expect(endpointId).toBeTruthy();

    // `session/preview-status` with proof mints legacy compat token only after `verify-control`.
    acceptProof = true;
    const statusWithProof = await h.call({
      method: 'session/preview-status',
      owner: ownerId,
      runtimeBaseUrl: 'https://runtime.example.test',
      params: {
        type: 'session/preview-status',
        machineId,
        workspaceId,
        sessionId,
        requestedByUserId: teammateId,
        renewEndpointId: endpointId,
        proof: {
          runtimeNonce: h.worker.runtimeNonce,
          requestId: randomUUID(),
          requestToken: 'proof-tok-1',
        },
      },
    });
    expect((statusWithProof.result as S.SessionPreviewStatusResponse).success).toBe(true);
    expect(
      (statusWithProof.result as S.SessionPreviewStatusResponse).connection?.publicUrl
    ).toContain('__lody_preview_token=');
    expect(verifyControlRequests.length).toBe(1);

    // `stopProcess: true` without proof is blocked when `requireProofForStopProcess: true`.
    const stopNoProof = await h.call({
      method: 'session/preview-revoke',
      owner: ownerId,
      runtimeBaseUrl: 'https://runtime.example.test',
      requireProofForStopProcess: true,
      params: {
        type: 'session/preview-revoke',
        machineId,
        workspaceId,
        sessionId,
        requestedByUserId: teammateId,
        stopProcess: true,
        reason: 'user_revoked',
      },
    });
    expect(stopNoProof.result).toMatchObject({
      success: false,
      error: 'grant_denied',
    });

    // Invalid proof on `stopProcess` fails via `verify-control`.
    acceptProof = false;
    const stopBadProof = await h.call({
      method: 'session/preview-revoke',
      owner: ownerId,
      runtimeBaseUrl: 'https://runtime.example.test',
      requireProofForStopProcess: true,
      params: {
        type: 'session/preview-revoke',
        machineId,
        workspaceId,
        sessionId,
        requestedByUserId: teammateId,
        stopProcess: true,
        reason: 'user_revoked',
        proof: {
          runtimeNonce: h.worker.runtimeNonce,
          requestId: randomUUID(),
          requestToken: 'bad-proof',
        },
      },
    });
    expect(stopBadProof.result).toMatchObject({
      success: false,
      error: 'grant_denied',
    });
  });

  it('stops only provably owned processes on stopProcess revoke and writes back runtime_lost on status after restart', async () => {
    const serverCode =
      "const s=require('http').createServer((_,r)=>r.end('owned'));s.listen(0,'127.0.0.1',()=>process.stdout.write(s.address().port+'\\n'));";
    const ownedChild = spawn(process.execPath, ['-e', serverCode], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const externalChild = spawn(process.execPath, ['-e', serverCode], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const readPort = (child: ReturnType<typeof spawn>) =>
      new Promise<number>((resolve, reject) => {
        let buf = '';
        child.stdout!.on('data', (c) => {
          const line = (buf += c.toString('utf8')).split('\n')[0]?.trim();
          if (line && /^\d+$/.test(line)) resolve(Number(line));
        });
        child.once('error', reject);
        child.once('exit', (c) => reject(new Error(`Server exited early (${c})`)));
      });

    try {
      const [ownedPort, externalPort] = await Promise.all([
        readPort(ownedChild),
        readPort(externalChild),
      ]);

      const upserts: Array<Record<string, unknown>> = [];
      const h = startWorkerHarness({
        hostHandler: (method, params) => {
          if (method === 'upsert-preview-state') {
            upserts.push(params);
            return { ok: true };
          }
          if (method === 'verify-control') {
            return { requesterUserId: ownerId, expiresAt: Date.now() + 60_000 };
          }
          throw new Error(`Unexpected host method: ${method}`);
        },
      });
      harnesses.push(h);

      // 1. Seed session 1 against `externalChild`, revoke with stopProcess:true & NO matching ownedRootPids.
      // Preview link must be revoked while externalChild stays alive.
      await h.call({
        method: 'session/preview-create',
        owner: ownerId,
        runtimeBaseUrl: 'https://runtime.example.test',
        params: {
          type: 'session/preview-create',
          machineId,
          workspaceId,
          sessionId: 'sess-unconfirmed' as S.SessionId,
          requestedByUserId: ownerId,
          target: { protocol: 'http', host: '127.0.0.1', port: externalPort },
          approval: {
            source: 'browser_address',
            targetClass: 'loopback',
            target: { protocol: 'http', host: '127.0.0.1', port: externalPort },
            confirmedByUserId: ownerId,
            confirmedAt: Date.now(),
          },
        },
      });
      const unconfirmedRevoke = await h.call({
        method: 'session/preview-revoke',
        owner: ownerId,
        runtimeBaseUrl: 'https://runtime.example.test',
        requireProofForStopProcess: true,
        ownedRootPids: [],
        params: {
          type: 'session/preview-revoke',
          machineId,
          workspaceId,
          sessionId: 'sess-unconfirmed' as S.SessionId,
          requestedByUserId: ownerId,
          stopProcess: true,
          reason: 'user_revoked',
          proof: {
            runtimeNonce: h.worker.runtimeNonce,
            requestId: randomUUID(),
            requestToken: 'valid-proof',
          },
        },
      });
      expect((unconfirmedRevoke.result as S.SessionPreviewRevokeResponse).connection?.status).toBe(
        'closed'
      );
      expect(externalChild.exitCode).toBeNull();

      // 2. Seed session 2 against `ownedChild`, revoke with `ownedRootPids: [ownedChild.pid]`.
      await h.call({
        method: 'session/preview-create',
        owner: ownerId,
        runtimeBaseUrl: 'https://runtime.example.test',
        params: {
          type: 'session/preview-create',
          machineId,
          workspaceId,
          sessionId: 'sess-owned' as S.SessionId,
          requestedByUserId: ownerId,
          target: { protocol: 'http', host: '127.0.0.1', port: ownedPort },
          approval: {
            source: 'browser_address',
            targetClass: 'loopback',
            target: { protocol: 'http', host: '127.0.0.1', port: ownedPort },
            confirmedByUserId: ownerId,
            confirmedAt: Date.now(),
          },
        },
      });
      const exited = once(ownedChild, 'exit');
      const ownedRevoke = await h.call({
        method: 'session/preview-revoke',
        owner: ownerId,
        runtimeBaseUrl: 'https://runtime.example.test',
        requireProofForStopProcess: true,
        ownedRootPids: [ownedChild.pid!],
        params: {
          type: 'session/preview-revoke',
          machineId,
          workspaceId,
          sessionId: 'sess-owned' as S.SessionId,
          requestedByUserId: ownerId,
          stopProcess: true,
          reason: 'user_revoked',
          proof: {
            runtimeNonce: h.worker.runtimeNonce,
            requestId: randomUUID(),
            requestToken: 'valid-proof-2',
          },
        },
      });
      expect((ownedRevoke.result as S.SessionPreviewRevokeResponse).connection?.status).toBe(
        'closed'
      );
      await exited;

      // 3. Simulate worker restart with Loro-seeded `active` preview: `status` must detect `runtime_lost` and write it back.
      const lostStatus = await h.call({
        method: 'session/preview-status',
        owner: ownerId,
        runtimeBaseUrl: 'https://runtime.example.test',
        preview: {
          connection: {
            status: 'active',
            endpointId: 'ep-lost-after-crash',
            publicUrl: 'https://lost.trycloudflare.com',
            target: { protocol: 'http', host: '127.0.0.1', port: externalPort },
            updatedAt: Date.now() - 5000,
          },
        },
        params: {
          type: 'session/preview-status',
          machineId,
          workspaceId,
          sessionId: 'sess-restarted' as S.SessionId,
          requestedByUserId: ownerId,
        },
      });
      expect(lostStatus.result).toMatchObject({
        success: true,
        connection: {
          status: 'closed',
          closedReason: 'runtime_lost',
        },
      });
      const runtimeLostWrite = upserts.find(
        (u) =>
          u.sessionId === 'sess-restarted' &&
          (u.preview as S.SessionPreviewDocState)?.connection?.closedReason === 'runtime_lost'
      );
      expect(runtimeLostWrite).toBeTruthy();
    } finally {
      if (ownedChild.exitCode === null && !ownedChild.killed) ownedChild.kill('SIGKILL');
      if (externalChild.exitCode === null && !externalChild.killed) externalChild.kill('SIGKILL');
    }
  });

  it('returns diagnosable { kind, message } errors and emits worker-idle-exit notice when idle', async () => {
    let exitedCode: number | undefined;
    const h = startWorkerHarness({
      idleTimeoutMs: 25,
      idleCheckIntervalMs: 15,
      onExit: (code) => {
        exitedCode = code;
      },
    });
    harnesses.push(h);

    const unknown = await h.call({
      method: 'session/preview-unknown',
      owner: ownerId,
      runtimeBaseUrl: 'https://runtime.example.test',
      params: {
        machineId,
        workspaceId,
        sessionId,
        requestedByUserId: ownerId,
      },
    });
    expect(unknown.error).toEqual({
      kind: 'invalid_input',
      message: 'Unknown preview method: session/preview-unknown',
    });

    await vi.waitFor(() => {
      expect(h.notices.some((n) => n.type === 'worker-idle-exit')).toBe(true);
    });
    await vi.waitFor(() => {
      expect(exitedCode).toBe(0);
    });
  });

  it('keeps endpoint acquire and unconfirmed workspace RPC create unblocked during slow background cloudflared preparation', async () => {
    const dlEntered = Promise.withResolvers<AbortSignal | undefined>();
    vi.mocked(ensureCloudflaredBinary).mockImplementationOnce(async ({ signal }) => {
      dlEntered.resolve(signal);
      return new Promise<string>((_resolve, reject) =>
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
      );
    });
    const h = startWorkerHarness({
      hostHandler: (method) => {
        if (method === 'upsert-preview-state') return { ok: true };
        throw new Error(`Unexpected host method: ${method}`);
      },
    });
    harnesses.push(h);

    const rep = await h.call({
      method: 'session/preview-candidate-report',
      owner: ownerId,
      activeUser: ownerId,
      runtimeBaseUrl: 'https://runtime.example.test',
      params: {
        type: 'session/preview-candidate-report',
        machineId,
        workspaceId,
        sessionId,
        target: target(),
      },
    });
    expect((rep.result as S.PreviewCandidateReportResponse).success).toBe(true);
    const dlSignal = await dlEntered.promise;
    expect(dlSignal?.aborted).toBe(false);

    const acq = await h.call({
      method: 'session/preview-endpoint-acquire',
      owner: ownerId,
      runtimeBaseUrl: 'https://runtime.example.test',
      params: {
        type: 'session/preview-endpoint-acquire',
        machineId,
        workspaceId,
        sessionId,
        requestedByUserId: ownerId,
        target: target(),
      },
    });
    const viewerUrl = (acq.result as S.SessionPreviewEndpointAcquireResponse).endpoint?.viewerUrl;
    expect(viewerUrl).toBeTruthy();

    const status = await h.call({
      method: 'session/preview-status',
      owner: ownerId,
      runtimeBaseUrl: 'https://runtime.example.test',
      params: {
        type: 'session/preview-status',
        machineId,
        workspaceId,
        sessionId,
        requestedByUserId: ownerId,
      },
    });
    expect((status.result as S.SessionPreviewStatusResponse).success).toBe(true);

    // Mirrors workspace RPC create without user approval while background download is still stalled.
    const createNoApproval = await h.call({
      method: 'session/preview-create',
      owner: ownerId,
      runtimeBaseUrl: 'https://runtime.example.test',
      params: {
        type: 'session/preview-create',
        machineId,
        workspaceId,
        sessionId,
        requestedByUserId: ownerId,
        target: target(),
      },
    });
    expect(createNoApproval.result).toMatchObject({
      success: false,
      error: 'user_confirmation_required',
    });

    const rev = await h.call({
      method: 'session/preview-revoke',
      owner: ownerId,
      runtimeBaseUrl: 'https://runtime.example.test',
      params: {
        type: 'session/preview-revoke',
        machineId,
        workspaceId,
        sessionId,
        requestedByUserId: ownerId,
      },
    });
    expect((rev.result as S.SessionPreviewRevokeResponse).success).toBe(true);
    expect(dlSignal?.aborted).toBe(true);
  });

  it('cleans up tunnels and endpoints across mismatched runtimeBaseUrl/empty owner and on stopProcess revoke', async () => {
    let exitedCode: number | undefined;
    let tunnelStopped = false;
    vi.mocked(startCloudflaredProcess).mockImplementationOnce(async (options) => {
      proxyOrigin = options.proxyOrigin;
      const exited = Promise.withResolvers<CloudflaredError | null>();
      return {
        origin: 'https://synthetic-cleanup-preview.trycloudflare.com',
        registered: Promise.resolve(),
        closed: exited.promise,
        stop: async () => {
          tunnelStopped = true;
          exited.resolve(null);
        },
      };
    });
    const upserts: Array<Record<string, unknown>> = [];
    const h = startWorkerHarness({
      idleTimeoutMs: 25,
      idleCheckIntervalMs: 15,
      onExit: (code) => {
        exitedCode = code;
      },
      hostHandler: (method, params) => {
        if (method === 'upsert-preview-state') {
          upserts.push(params);
          return { ok: true };
        }
        throw new Error(`Unexpected host method: ${method}`);
      },
    });
    harnesses.push(h);

    await h.call({
      method: 'session/preview-create',
      owner: ownerId,
      runtimeBaseUrl: 'https://runtime.example.test',
      params: {
        type: 'session/preview-create',
        machineId,
        workspaceId,
        sessionId,
        requestedByUserId: ownerId,
        target: target(),
        approval: approvalFor(ownerId),
      },
    });
    await h.call({
      method: 'session/preview-endpoint-acquire',
      owner: ownerId,
      runtimeBaseUrl: 'https://runtime.example.test',
      params: {
        type: 'session/preview-endpoint-acquire',
        machineId,
        workspaceId,
        sessionId,
        requestedByUserId: ownerId,
        target: target(),
      },
    });

    // Simulate cleanup sent with empty owner and null runtimeBaseUrl (e.g., deleted session meta).
    const cleanup = await h.call({
      method: 'session/preview-cleanup',
      owner: '',
      runtimeBaseUrl: null,
      params: {
        machineId,
        workspaceId,
        sessionId,
        reason: 'session_ended',
      },
    });
    expect(cleanup.result).toMatchObject({ success: true });
    expect(tunnelStopped).toBe(true);
    expect((upserts.at(-1)?.preview as S.SessionPreviewDocState)?.connection?.status).toBe(
      'closed'
    );

    // Worker becomes idle once cleanup clears both tunnel and endpoints.
    await vi.waitFor(() => {
      expect(exitedCode).toBe(0);
    });
  });
});
