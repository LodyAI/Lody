import net from 'node:net';
import { randomUUID } from 'node:crypto';
import type { CloudRemotePreviewPort } from '@lody/platform';
import * as S from '@lody/shared';
import type { LoroDocumentManager } from '@/lib/loro/doc';
import type { Logger } from '@/utils/logger';
import { formatErrorMessage } from '@/utils/format-error';
import { LocalPreviewProxyManager, createPreviewTargetTransport } from './local-preview-proxy';
import { QuickTunnelSession, type PreviewCloseReason } from './quick-tunnel-session';
import { stopPreviewTargetProcess } from './preview-process';

type Doc = Awaited<ReturnType<LoroDocumentManager['getOrCreateSessionDoc']>>;
type Room = ReturnType<typeof S.getSessionRoomId>;
type DocRec = { meta?: unknown; exists?: boolean; e?: boolean; deleted?: boolean };
type Deps = {
  logger: Logger;
  workspaceDocument: {
    getOrCreateSessionDoc(
      id: S.SessionId
    ): Promise<Pick<Doc, 'getPreviewState' | 'setPreviewState'>>;
    repo: {
      getDocMeta(r: Room): Promise<DocRec | undefined | null>;
      upsertDocMeta(r: Room, patch: Partial<S.SessionMeta>): Promise<unknown>;
    };
  };
  machineId: S.MachineId;
  workspaceId: S.WorkspaceId;
  userId: string;
  runtimeBaseUrl: string | null;
  remotePreview: CloudRemotePreviewPort | null;
  verifySessionAccess?: (i: {
    sessionId: S.SessionId;
    requesterUserId: string;
    localProjectId?: string;
  }) => Promise<{ allowed: boolean; message?: string }>;
  now?: () => number;
  runtimeNonce?: string;
  stopTargetProcess?: (t: S.PreviewTarget, sessionId?: S.SessionId) => Promise<unknown>;
};
type Fail = { code: S.PreviewErrorCode; message: string; retryable: boolean };
type AccessOpts = {
  accessRequesterUserId?: string;
  skipAccessCheck?: boolean;
  includeLegacyToken?: boolean;
};
type ScopeReq = { machineId: S.MachineId; workspaceId: S.WorkspaceId; sessionId: S.SessionId };

const slotsByMachine = new Map<S.MachineId, Set<string>>();
const NO_LISTEN = /^(ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|EADDRNOTAVAIL|EAFNOSUPPORT)$/;
const SCOPE = 'Preview request does not match this CLI machine or workspace.';
const fail = (code: S.PreviewErrorCode, message: string, retryable = false): Fail => ({
  code,
  message,
  retryable,
});
const isFail = (v: unknown): v is Fail => !!v && typeof v === 'object' && 'code' in v;
const normHost = (h: string) =>
  h
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/, '$1');
const sameOrigin = (a: S.PreviewTarget | undefined, b: S.PreviewTarget) =>
  !!a && a.protocol === b.protocol && normHost(a.host) === normHost(b.host) && a.port === b.port;
const sum = <T extends string>(v?: { status: T; updatedAt?: number }) =>
  v && { status: v.status, updatedAt: v.updatedAt };
const bad = <B extends object, E extends object = Record<string, never>>(b: B, f: Fail, e?: E) => ({
  ...b,
  success: false as const,
  ...e,
  error: f.code,
  message: f.message,
});
const failConn = (
  stage: 'create' | 'connect' | 'revoke',
  f: Fail,
  updatedAt: number,
  prev?: S.PreviewConnection,
  target?: S.PreviewTarget
): S.PreviewConnection => ({
  ...prev,
  status: 'failed',
  publicUrl: undefined,
  ...(target && { target }),
  updatedAt,
  error: { stage, errorCode: f.code, message: f.message, retryable: f.retryable },
});
const closeConn = (
  cur?: S.PreviewConnection,
  closedReason?: PreviewCloseReason,
  at?: number
): S.PreviewConnection => ({
  ...cur,
  status: 'closed',
  publicUrl: undefined,
  closedReason,
  error: undefined,
  ...(at !== undefined && { updatedAt: at }),
});
const withLegacyPreviewToken = <T extends { success: boolean; connection?: S.PreviewConnection }>(
  res: T,
  includeLegacyToken?: boolean
): T => {
  if (!includeLegacyToken || !res.success || res.connection?.status !== 'active') return res;
  const rawUrl = res.connection.publicUrl;
  if (!rawUrl) return res;
  const url = new URL(rawUrl);
  if (url.searchParams.get(S.PREVIEW_ACCESS_TOKEN_QUERY_PARAM)) return res;
  return {
    ...res,
    connection: {
      ...res.connection,
      publicUrl: S.setPreviewQueryParamInUrl(
        url,
        S.PREVIEW_ACCESS_TOKEN_QUERY_PARAM,
        res.connection.endpointId || 'compat'
      ).toString(),
    },
  };
};
async function settleAll(ps: Promise<unknown>[], msg: string) {
  const rs = await Promise.allSettled(ps);
  const errs = rs.flatMap((r) => (r.status === 'rejected' ? [r.reason] : []));
  if (errs.length) throw new AggregateError(errs, msg);
}
function normalizeTarget(t: S.PreviewTarget): S.PreviewTarget | Fail {
  if (t.protocol !== 'http' && t.protocol !== 'https')
    return fail('invalid_protocol', 'HTTP(S) only.');
  if (!Number.isInteger(t.port) || t.port < 1 || t.port > 65535)
    return fail('invalid_port', `Invalid port: ${t.port}`);
  const host = normHost(t.host);
  const cls = S.classifyBrowserHostname(host);
  if (cls === 'prohibited') return fail('host_prohibited', `Unsafe preview host: ${t.host}.`);
  // INVARIANT: managed preview reaches THIS machine's loopback only (literal IP or exact localhost).
  if (cls !== 'loopback' || (host !== 'localhost' && net.isIP(host) === 0))
    return fail('host_not_loopback', `Loopback host required: ${t.host}.`);
  const p = t.path?.trim();
  const path = p && /^\/(?!\/)/.test(p) && !/^https?:\/\//i.test(p) ? p : undefined;
  if (t.path !== undefined && !path)
    return fail('local_server_unreachable', 'Path must start with "/".');
  return { protocol: t.protocol, host, port: t.port, ...(path && { path }) };
}
async function probeLoopback(t: S.PreviewTarget): Promise<Fail | { connectionAddress: string }> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error('HTTP probe timed out')), 3_000).unref?.();
  const hStr = t.host.includes(':') ? `[${t.host}]` : t.host;
  const url = new URL(`${t.protocol}://${hStr}:${t.port}${t.path ?? '/'}`);
  try {
    const hosts = t.host === 'localhost' ? ['::1', '127.0.0.1'] : [t.host];
    const probe = async (h: string) => {
      const tr = createPreviewTargetTransport(t, h);
      try {
        (await tr.request(url, { method: 'HEAD', signal: ac.signal })).destroy();
        return (ac.abort(), h);
      } finally {
        await tr.destroy();
      }
    };
    return { connectionAddress: await Promise.any(hosts.map(probe)) };
  } catch (err) {
    const errs = err instanceof AggregateError ? err.errors : [err];
    const isNo = (e: unknown) =>
      e instanceof Error && 'code' in e && NO_LISTEN.test(String(e.code));
    if (errs.length && errs.every(isNo))
      return fail('port_not_listening', `No server on ${t.host}:${t.port}.`, true);
    return fail(
      'local_server_unreachable',
      `HTTP probe failed: ${formatErrorMessage(errs.at(-1))}`,
      true
    );
  } finally {
    clearTimeout(timer);
  }
}

export class PreviewService {
  private readonly tunnels = new Map<S.SessionId, QuickTunnelSession>();
  private readonly reports = new Map<S.SessionId, object>();
  private readonly reported = new Map<
    S.SessionId,
    { target: S.PreviewTarget; ac: AbortController; done: Promise<unknown> }
  >();
  private readonly ops = new Map<S.SessionId, Promise<unknown>>();
  private readonly writes = new Map<S.SessionId, Promise<unknown>>();
  private readonly cancelled = new Map<S.SessionId, AbortController>();
  private readonly usedIds = new Map<string, number>();
  private readonly attempts: number[] = [];
  private readonly localProxy: LocalPreviewProxyManager;
  /** Remote-only admission nonce; restart invalidates retained RPCs. */
  readonly controlAuthority: { readonly runtimeNonce: string };
  constructor(private readonly deps: Deps) {
    this.controlAuthority = { runtimeNonce: deps.runtimeNonce ?? randomUUID() };
    this.localProxy = new LocalPreviewProxyManager({ logger: deps.logger, now: deps.now });
  }
  async reportCandidate(
    req: S.PreviewCandidateReportRequest,
    userId?: string
  ): Promise<S.PreviewCandidateReportResponse> {
    const sid = req.sessionId;
    const base = { type: 'session/preview-candidate-report_response' as const, sessionId: sid };
    if (this.badScope(req)) return bad(base, fail('session_mismatch', SCOPE));
    const tok = {};
    this.reports.set(sid, tok);
    const cur = () => this.reports.get(sid) === tok;
    try {
      const meta = await this.getMeta(sid);
      const norm = normalizeTarget(req.target);
      const now = this.now();
      const res = isFail(meta) ? meta : isFail(norm) ? norm : await probeLoopback(norm);
      const f = isFail(res) ? res : null;
      const at = f ? this.now() : now;
      const candidate: S.PreviewCandidate = {
        status: f ? 'invalid' : 'available',
        candidateId: randomUUID(),
        target: isFail(norm) ? req.target : norm,
        source: req.source,
        reportedAt: now,
        updatedAt: at,
        validation: f
          ? { lastCheckedAt: at, stage: 'report', ok: false, errorCode: f.code, message: f.message }
          : { lastCheckedAt: now, stage: 'report', ok: true },
      };
      await this.patch(sid, { cand: candidate }, cur);
      if (f) return bad(base, f, { candidate });
      const { remotePreview, runtimeBaseUrl } = this.deps;
      const can =
        cur() && userId && remotePreview && runtimeBaseUrl && !isFail(meta) && !isFail(norm);
      if (can && !(await this.checkAccess(sid, userId, meta)) && cur())
        this.startReported(req, norm, userId);
      return { ...base, success: true, candidate };
    } finally {
      if (cur()) this.reports.delete(sid);
    }
  }
  private startReported(
    req: S.PreviewCandidateReportRequest,
    target: S.PreviewTarget,
    uid: string
  ) {
    const sid = req.sessionId;
    const prev = this.reported.get(sid);
    if (prev && !prev.ac.signal.aborted && sameOrigin(prev.target, target)) return;
    prev?.ac.abort(new Error('Replaced'));
    if (prev) this.tunnels.get(sid)?.cancel('replaced');
    const ac = new AbortController();
    const done = this.serialize(sid, async () => {
      ac.signal.throwIfAborted();
      const m = await this.getMeta(sid);
      ac.signal.throwIfAborted();
      if (isFail(m) || m.cand?.status !== 'available' || !sameOrigin(m.cand.target, target)) return;
      const cr = {
        ...req,
        type: 'session/preview-create' as const,
        requestedByUserId: uid,
        target,
      };
      await this.createExclusive(cr, ac.signal, 'agent-report');
    });
    const entry = { target, ac, done };
    this.reported.set(sid, entry);
    void done
      .catch((e) => !ac.signal.aborted && this.deps.logger.error('Failed to prepare preview', e))
      .finally(() => this.reported.get(sid) === entry && this.reported.delete(sid));
  }
  private async validateCreateRequest(
    req: Omit<S.SessionPreviewCreateRequest, 'approval'> & {
      approval?: S.SessionPreviewCreateRequest['approval'];
    },
    src: 'user' | 'agent-report',
    opts?: AccessOpts
  ): Promise<
    | { ok: true; meta: Awaited<ReturnType<PreviewService['getMeta']>>; target: S.PreviewTarget }
    | { ok: false; response: S.SessionPreviewCreateResponse }
  > {
    const { sessionId: sid, requestedByUserId: uid, approval: app } = req;
    const base = { type: 'session/preview-create_response' as const, sessionId: sid };
    if (this.badScope(req))
      return { ok: false, response: bad(base, fail('session_mismatch', SCOPE)) };
    const now = this.now();
    const rej = (f: Fail, t?: S.PreviewTarget): S.SessionPreviewCreateResponse =>
      bad(base, f, { connection: failConn('create', f, now, undefined, t) });
    const meta = await this.getMeta(sid, req, opts);
    if (isFail(meta)) return { ok: false, response: rej(meta) };
    if (
      src === 'user' &&
      (!app ||
        app.confirmedByUserId !== uid ||
        app.confirmedAt < now - 300_000 ||
        app.confirmedAt > now + 60_000)
    )
      return {
        ok: false,
        response: rej(fail('user_confirmation_required', 'Confirmation required.'), req.target),
      };
    const target = normalizeTarget(req.target);
    if (isFail(target)) return { ok: false, response: rej(target, req.target) };
    if (src === 'user' && app) {
      const ok = normalizeTarget(app.target);
      if (
        isFail(ok) ||
        S.classifyBrowserHostname(target.host) !== app.targetClass ||
        !sameOrigin(ok, target)
      )
        return {
          ok: false,
          response: rej(fail('target_changed', 'Approved target origin mismatch.'), target),
        };
    }
    return { ok: true, meta, target };
  }
  async createPreview(
    req: S.SessionPreviewCreateRequest,
    opts?: AccessOpts
  ): Promise<S.SessionPreviewCreateResponse> {
    const sid = req.sessionId;
    const base = { type: 'session/preview-create_response' as const, sessionId: sid };
    const pre = await this.validateCreateRequest(req, 'user', opts);
    if (!pre.ok) return pre.response;
    const rep = this.reported.get(sid);
    if (rep) {
      await rep.done.catch(() => {});
      if (rep.ac.signal.aborted)
        return bad(base, fail('preview_already_active', 'Preparation cancelled.'));
    }
    if (this.ops.has(sid))
      return bad(base, fail('preview_already_active', 'Operation in progress.'));
    const ac = new AbortController();
    this.cancelled.set(sid, ac);
    const run = async () =>
      withLegacyPreviewToken(
        await this.createExclusive(req, ac.signal, 'user', opts),
        opts?.includeLegacyToken
      );
    return this.serialize(sid, run).finally(() => this.cancelled.delete(sid));
  }
  private async createExclusive(
    req: Omit<S.SessionPreviewCreateRequest, 'approval'> & {
      approval?: S.SessionPreviewCreateRequest['approval'];
    },
    sig: AbortSignal,
    src: 'user' | 'agent-report',
    opts?: AccessOpts
  ): Promise<S.SessionPreviewCreateResponse> {
    const { sessionId: sid, requestedByUserId: uid } = req;
    const base = { type: 'session/preview-create_response' as const, sessionId: sid };
    const validated = await this.validateCreateRequest(req, src, opts);
    if (!validated.ok) return validated.response;
    const now = this.now();
    const rej = (f: Fail, t?: S.PreviewTarget) =>
      bad(base, f, { connection: failConn('create', f, now, undefined, t) });
    const { meta, target } = validated;
    if (isFail(meta)) return rej(meta);
    sig.throwIfAborted();
    const probe = await probeLoopback(target);
    sig.throwIfAborted();
    if (isFail(probe)) return rej(probe, target);
    const cur = meta.conn;
    if (
      cur?.status === 'active' &&
      !req.restart &&
      sameOrigin(cur.target, target) &&
      this.tunnels.get(sid)?.active
    )
      return { ...base, success: true, connection: cur };
    const cutoff = now - S.PREVIEW_CREATE_RATE_LIMIT_WINDOW_MS;
    while (this.attempts.length && (this.attempts[0] ?? 0) < cutoff) this.attempts.shift();
    if (this.attempts.length >= S.PREVIEW_CREATE_RATE_LIMIT_MAX)
      return rej(fail('resource_limit_exceeded', 'Too many preview attempts.', true));
    this.attempts.push(now);
    const eid = randomUUID();
    const creating: S.PreviewConnection = {
      status: 'creating',
      endpointId: eid,
      target,
      approvedByUserId: uid,
      createdAt: now,
      updatedAt: now,
      idleTimeoutMs: S.DEFAULT_PREVIEW_IDLE_TIMEOUT_MS,
    };
    await this.setConn(sid, creating);
    const failC = async (f: Fail) => {
      const failed = failConn('connect', f, this.now(), creating);
      return (await this.setConn(sid, failed), bad(base, f, { connection: failed }));
    };
    const { runtimeBaseUrl, remotePreview, machineId, logger } = this.deps;
    if (!remotePreview || !runtimeBaseUrl)
      return failC(fail('tunnel_not_configured', 'Remote preview unavailable.'));
    await this.closeTunnel(sid, 'replaced');
    sig.throwIfAborted();
    const slots = slotsByMachine.get(machineId) ?? new Set<string>();
    if (slots.size >= S.DEFAULT_PREVIEW_MAX_ACTIVE_TUNNELS_PER_MACHINE)
      return failC(fail('resource_limit_exceeded', 'Close an active preview first.', true));
    slotsByMachine.set(machineId, slots.add(`${this.deps.workspaceId}:${sid}`));
    try {
      sig.throwIfAborted();
      const handle = new QuickTunnelSession({
        endpointId: eid,
        sessionId: sid,
        target,
        connectionAddress: probe.connectionAddress,
        runtimeBaseUrl,
        logger,
        now: this.now,
        requireToken: false,
      });
      this.tunnels.set(sid, handle);
      const ep = await handle.ready;
      sig.throwIfAborted();
      if (!handle.active) throw new Error('Quick Tunnel closed before activation');
      const active: S.PreviewConnection = {
        ...creating,
        status: 'active',
        publicUrl: ep.viewerUrl,
        updatedAt: this.now(),
      };
      await this.setConn(sid, active);
      sig.throwIfAborted();
      this.watchClose(sid, handle, active);
      return { ...base, success: true, connection: active };
    } catch (error) {
      let err = error;
      await (
        this.tunnels.has(sid)
          ? this.closeTunnel(sid, 'revoked')
          : Promise.resolve(this.releaseSlot(sid))
      ).catch((ce) => {
        if (ce !== error)
          err = new AggregateError([error, ce], 'Preview cleanup failed', { cause: error });
      });
      const msg = `Preview tunnel failed: ${formatErrorMessage(err)}`;
      logger.warn(
        `[${sid}] ${msg} (source=${src} target=${target.protocol}://${target.host}:${target.port})`
      );
      return failC(fail('tunnel_creation_failed', msg, true));
    }
  }
  private watchClose(sid: S.SessionId, handle: QuickTunnelSession, active: S.PreviewConnection) {
    void handle.closed
      .then((res) =>
        this.serialize(sid, async () => {
          if (this.tunnels.get(sid) !== handle) return;
          this.tunnels.delete(sid);
          this.releaseSlot(sid);
          if (!res.error) return this.setConn(sid, closeConn(active, res.reason, this.now()));
          const meta = await this.getMeta(sid);
          const c = isFail(meta) ? undefined : meta.conn;
          if (!c || c.endpointId !== active.endpointId || c.status !== 'active') return;
          const f = fail(
            'tunnel_creation_failed',
            `Preview disconnected: ${res.error.message}`,
            true
          );
          this.deps.logger.warn(`[${sid}] Preview disconnected: ${res.error.message}`);
          await this.setConn(sid, failConn('connect', f, this.now(), c));
        })
      )
      .catch((e: unknown) => this.deps.logger.error('Failed to publish closure', e));
  }
  async acquireEndpoint(
    req: ScopeReq & { requestedByUserId: string; target: S.PreviewTarget }
  ): Promise<S.SessionPreviewEndpointAcquireResponse> {
    const sid = req.sessionId;
    const base = { type: 'session/preview-endpoint-acquire_response' as const, sessionId: sid };
    const meta = await this.getMeta(sid, req);
    if (isFail(meta)) return bad(base, meta);
    const target = normalizeTarget(req.target);
    if (isFail(target)) return bad(base, target);
    const probe = await probeLoopback(target);
    if (isFail(probe)) return bad(base, probe);
    const c = meta.conn;
    const shareUrl =
      c?.status === 'active' &&
      c.publicUrl &&
      sameOrigin(c.target, target) &&
      this.tunnels.get(sid)?.active
        ? c.publicUrl
        : undefined;
    const ep = await this.localProxy.acquire({
      sessionId: sid,
      target,
      connectionAddress: probe.connectionAddress,
      shareUrl,
    });
    return { ...base, success: true, endpoint: ep };
  }
  async releaseEndpoint(
    req: ScopeReq & { endpointId: string }
  ): Promise<S.SessionPreviewEndpointReleaseResponse> {
    const base = {
      type: 'session/preview-endpoint-release_response' as const,
      sessionId: req.sessionId,
      endpointId: req.endpointId,
    };
    if (this.badScope(req)) return bad(base, fail('session_mismatch', SCOPE));
    return (
      await this.localProxy.release(req.sessionId, req.endpointId), { ...base, success: true }
    );
  }
  async closeSessionPreviewForCleanup(sid: S.SessionId, reason: string) {
    this.cancelWork(sid, reason, 'session_ended');
    return this.serialize(sid, async () => {
      const ps = [
        this.closeTunnel(sid, 'session_ended'),
        this.localProxy.closeSession(sid, reason),
      ];
      await settleAll(ps, 'Session preview cleanup failed');
      const meta = await this.getMeta(sid);
      const cur = !isFail(meta) ? meta.conn : undefined;
      if (cur && cur.status !== 'closed')
        await this.setConn(sid, closeConn(cur, 'session_ended', this.now()));
    });
  }
  async closeAllActiveTunnelsForCleanup(reason: string) {
    this.reports.clear();
    const ids = new Set([...this.tunnels.keys(), ...this.ops.keys(), ...this.reported.keys()]);
    const ps = [...ids].map((id) => this.closeSessionPreviewForCleanup(id, reason));
    await settleAll([...ps, this.localProxy.closeAll(reason)], 'Preview shutdown failed');
  }
  async revokePreview(
    req: S.SessionPreviewRevokeRequest,
    opts?: AccessOpts
  ): Promise<S.SessionPreviewRevokeResponse> {
    const sid = req.sessionId;
    const base = { type: 'session/preview-revoke_response' as const, sessionId: sid };
    if (this.badScope(req)) return bad(base, fail('session_mismatch', SCOPE));
    const meta = await this.getMeta(sid);
    const now = this.now();
    if (isFail(meta)) return bad(base, meta, { connection: failConn('revoke', meta, now) });
    const uid = opts?.accessRequesterUserId ?? req.requestedByUserId;
    if (!opts?.skipAccessCheck || req.stopProcess) {
      const denied = await this.checkAccess(sid, uid, meta);
      if (denied) return bad(base, denied);
    }
    this.cancelWork(sid, 'Preview revoked', 'revoked');
    return this.serialize(sid, async () => {
      const { conn: cur, cand: c } = meta;
      const stopT =
        this.localProxy.getSessionTarget(sid) ??
        cur?.target ??
        (c?.status && c.status !== 'invalid' && c.status !== 'none' ? c.target : undefined);
      await this.closeTunnel(sid, 'revoked');
      let stopErr: string | undefined;
      if (req.stopProcess) {
        await this.localProxy.closeSession(sid, 'Preview closed');
        const norm = stopT ? normalizeTarget(stopT) : undefined;
        if (isFail(norm)) stopErr = norm.message;
        else if (norm) {
          const stop = this.deps.stopTargetProcess;
          const p = stop
            ? stop(norm, sid)
            : stopPreviewTargetProcess(norm, { logger: this.deps.logger });
          await p.catch((e) => (stopErr = formatErrorMessage(e)));
        }
      }
      const revoked = closeConn(cur, 'revoked', now);
      await this.setConn(sid, revoked);
      if (stopErr) return bad(base, fail('internal_error', stopErr), { connection: revoked });
      return { ...base, success: true, connection: revoked };
    });
  }
  async authorizeRemoteControl(
    sid: S.SessionId,
    uid: string,
    operation: S.PreviewControlOperation,
    proof: S.PreviewControlProof
  ) {
    const meta = await this.getMeta(sid);
    if (isFail(meta)) throw new Error(meta.message);
    const isDev = operation.action === 'ios-simulator' || operation.action === 'android-emulator';
    if (isDev && meta.userId !== uid)
      throw new Error('Only the session initiator can manage this preview.');
    const p = S.PreviewControlProofSchema.parse(proof);
    const verify = this.deps.remotePreview?.verifyControl;
    if (!verify) throw new Error('Remote preview authorization is unavailable.');
    const { runtimeNonce } = this.controlAuthority;
    if (p.runtimeNonce !== runtimeNonce) throw new Error('Preview runtime changed. Retry.');
    for (const [id, exp] of this.usedIds) if (exp <= this.now()) this.usedIds.delete(id);
    if (this.usedIds.has(p.requestId)) throw new Error('Preview control request already used.');
    const { workspaceId, machineId } = this.deps;
    const v = await verify({
      intent: {
        workspaceId,
        machineId,
        sessionId: sid,
        requesterUserId: uid,
        operation,
        runtimeNonce,
        requestId: p.requestId,
      },
      requestToken: p.requestToken,
      localProjectId: meta.localProjectId,
    });
    if (v.requesterUserId !== uid || v.expiresAt <= this.now())
      throw new Error('Preview control identity or expiry is invalid.');
    // No async gap between duplicate check and consume: concurrent duplicates execute once.
    if (this.usedIds.has(p.requestId)) throw new Error('Preview control request already used.');
    this.usedIds.set(p.requestId, v.expiresAt);
    const denied = !isDev ? await this.checkAccess(sid, uid, meta) : null;
    if (denied) throw new Error(denied.message);
  }
  async getStatus(
    req: S.SessionPreviewStatusRequest,
    opts?: AccessOpts
  ): Promise<S.SessionPreviewStatusResponse> {
    const sid = req.sessionId;
    const base = { type: 'session/preview-status_response' as const, sessionId: sid };
    const meta = await this.getMeta(sid, req, opts);
    if (isFail(meta)) return bad(base, meta);
    const cur = meta.conn;
    const handle = this.tunnels.get(sid);
    if (!handle) {
      const lost = (cur?.status === 'active' || cur?.status === 'creating') && !this.ops.has(sid);
      return { ...base, success: true, connection: lost ? closeConn(cur, 'runtime_lost') : cur };
    }
    if (cur?.status === 'creating') return { ...base, success: true, connection: cur };
    if (req.renewEndpointId && req.renewEndpointId === cur?.endpointId) handle.activity(true);
    if (handle.active)
      return withLegacyPreviewToken(
        { ...base, success: true, connection: cur, expiresAt: handle.expiresAt },
        opts?.includeLegacyToken
      );
    const out = await handle.closed;
    if (!out.error) return { ...base, success: true, connection: closeConn(cur, out.reason) };
    const f = fail('tunnel_creation_failed', out.error.message, true);
    return {
      ...base,
      success: true,
      connection: failConn('connect', f, this.now(), cur, cur?.target),
    };
  }
  private cancelWork(sid: S.SessionId, msg: string, reason: PreviewCloseReason) {
    this.reports.delete(sid);
    this.reported.get(sid)?.ac.abort(new Error(msg));
    this.cancelled.get(sid)?.abort(new Error(msg));
    this.tunnels.get(sid)?.cancel(reason);
  }
  private async closeTunnel(sid: S.SessionId, reason: PreviewCloseReason) {
    const h = this.tunnels.get(sid);
    if (!h) return;
    this.tunnels.delete(sid);
    await h.close(reason).finally(() => this.releaseSlot(sid));
  }
  private releaseSlot(sid: S.SessionId) {
    const slots = slotsByMachine.get(this.deps.machineId);
    slots?.delete(`${this.deps.workspaceId}:${sid}`);
    if (slots?.size === 0) slotsByMachine.delete(this.deps.machineId);
  }
  private async getMeta(
    sid: S.SessionId,
    req?: ScopeReq & { requestedByUserId: string },
    opts?: AccessOpts
  ) {
    if (req && this.badScope(req)) return fail('session_mismatch', SCOPE);
    const ws = this.deps.workspaceDocument;
    const rec = await ws.repo.getDocMeta(S.getSessionRoomId(sid));
    if (!rec?.meta || S.isLoroRepoDocDeleted(rec))
      return fail('session_not_found', `Session not found: ${sid}`);
    const raw = rec.meta as Record<string, unknown>;
    if (typeof raw.userId !== 'string' || typeof raw.machineId !== 'string')
      throw new Error('Invalid session metadata');
    if (raw.machineId !== this.deps.machineId) return fail('session_mismatch', SCOPE);
    if (raw.isArchived === true)
      return fail('session_archived', 'Archived sessions cannot manage remote previews.');
    const p = raw.project as { kind?: unknown; localProjectId?: unknown } | undefined;
    const lp =
      p?.kind === 'local' && typeof p.localProjectId === 'string'
        ? p.localProjectId
        : raw.localProjectId;
    const prev = await (await ws.getOrCreateSessionDoc(sid)).getPreviewState();
    const meta = {
      userId: raw.userId,
      localProjectId: typeof lp === 'string' ? lp : undefined,
      cand: prev?.candidate,
      conn: prev?.connection,
    };
    const uid = opts?.accessRequesterUserId ?? req?.requestedByUserId;
    const denied =
      req && !opts?.skipAccessCheck && uid ? await this.checkAccess(sid, uid, meta) : null;
    return denied ?? meta;
  }
  private async checkAccess(
    sid: S.SessionId,
    userId: string,
    meta: { userId: string; localProjectId?: string }
  ) {
    if (userId === this.deps.userId) return null;
    if (!this.deps.verifySessionAccess)
      return userId === meta.userId
        ? null
        : fail('grant_denied', 'Only an authorized member can manage this preview.');
    const i = { sessionId: sid, requesterUserId: userId, localProjectId: meta.localProjectId };
    const a = await this.deps.verifySessionAccess(i);
    return a.allowed ? null : fail('grant_denied', a.message ?? 'Access denied.');
  }
  private badScope = (r: { machineId: S.MachineId; workspaceId: S.WorkspaceId }) =>
    r.machineId !== this.deps.machineId || r.workspaceId !== this.deps.workspaceId;
  private setConn = (sid: S.SessionId, conn: S.PreviewConnection) => this.patch(sid, { conn });
  private now = () => Math.round(this.deps.now?.() ?? S.getServerNow());
  private patch(
    sid: S.SessionId,
    p: { cand?: S.PreviewCandidate; conn?: S.PreviewConnection },
    cur = () => true
  ) {
    const run = async () => {
      if (!cur()) return;
      const ws = this.deps.workspaceDocument;
      const doc = await ws.getOrCreateSessionDoc(sid);
      const next: S.SessionPreviewDocState = {
        ...((await doc.getPreviewState()) ?? {}),
        ...('cand' in p && { candidate: p.cand }),
        ...('conn' in p && { connection: p.conn }),
      };
      if (!cur()) return;
      await doc.setPreviewState(next);
      const summary = {
        previewCandidate: sum(next.candidate),
        previewConnection: sum(next.connection),
      };
      await ws.repo.upsertDocMeta(S.getSessionRoomId(sid), summary);
    };
    return this.serialize(sid, run, this.writes);
  }
  private serialize<T>(sid: S.SessionId, fn: () => Promise<T>, q = this.ops): Promise<T> {
    const op = (q.get(sid) ?? Promise.resolve()).then(fn, fn);
    q.set(sid, op);
    const clear = () => void (q.get(sid) === op && q.delete(sid));
    void op.then(clear, clear);
    return op;
  }
}
