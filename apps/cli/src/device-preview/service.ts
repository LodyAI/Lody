import { randomUUID } from 'node:crypto';
import {
  DEFAULT_PREVIEW_IDLE_TIMEOUT_MS as IDLE_MS,
  type AndroidEmulatorCommand,
  type AndroidEmulatorQuality as Quality,
  type AndroidEmulatorRequest,
  type AndroidEmulatorResponse,
  type IosSimulatorResponse,
  type SessionId,
} from '@lody/shared';
import type { Logger } from '@/utils/logger';
import { deferred, type Deferred } from '@/utils/managed-runtime';
import { LocalPreviewProxyManager } from '@/preview/local-preview-proxy';
import { KeyedSerializer } from '@/preview/keyed-serializer';
import { QuickTunnelSession } from '@/preview/quick-tunnel-session';
import type { SimulatorIceServer } from './webrtc';

export type DeviceEntry = NonNullable<AndroidEmulatorResponse['devices']>[number];
export type DevicePreview = NonNullable<AndroidEmulatorResponse['preview']>;
export type DeviceCommand = AndroidEmulatorCommand | { action: 'exterior'; id: string };
export type DeviceRequest = Omit<AndroidEmulatorRequest, 'command'> & { command: DeviceCommand };
export type DeviceResponse = Omit<IosSimulatorResponse, 'type' | 'devices' | 'preview'> & {
  devices?: DeviceEntry[];
  preview?: DevicePreview;
};
type Ext = NonNullable<DeviceResponse['exterior']>;
type Ice = { iceServers: SimulatorIceServer[]; expiresAt: number };
type Gw = { port: number; path: string; remotePath: string; close(): Promise<void> };
type Ep = {
  phase: DevicePreview['phase'];
  viewerUrl?: string;
  message?: string;
  done: Promise<void>;
  renew?: () => void;
};
type TunnelFn = (
  o: ConstructorParameters<typeof QuickTunnelSession>[0]
) => Pick<QuickTunnelSession, 'ready' | 'closed' | 'cancel' | 'activity'>;

export class DeviceControlLeases {
  private readonly m = new Map<string, [string, string]>();
  occupancy = (id: string, o: string): 'available' | 'this-session' | 'other-session' =>
    !this.m.has(id) ? 'available' : this.m.get(id)![0] === o ? 'this-session' : 'other-session';
  acquire = (id: string, o: string, g: string) => !this.m.has(id) && (this.m.set(id, [o, g]), true);
  owns = (id: string, o: string, g: string) =>
    this.m.get(id)?.[0] === o && this.m.get(id)?.[1] === g;
  release = (id: string, o: string, g: string) => void (this.owns(id, o, g) && this.m.delete(id));
}
export const deviceControlLeases = new DeviceControlLeases();

export type DeviceConnection = {
  closed: Promise<void | 'idle'>;
  stop(): Promise<void>;
  gateway(ctx: {
    operationId: string;
    signal: AbortSignal;
    active(): boolean;
    renew(): void;
    iceServers(): Promise<SimulatorIceServer[]>;
  }): Promise<Gw>;
};
export type DevicePreviewAdapter = {
  platform: 'ios' | 'android';
  viewerAttachTimeoutMs?: number;
  environmentMessage: string;
  normalize(id: string): string;
  list(s?: AbortSignal): Promise<DeviceEntry[]>;
  prepare(s: AbortSignal): Promise<string>;
  boot(id: string, s: AbortSignal): Promise<void>;
  shutdown?(id: string, s?: AbortSignal): Promise<void>;
  open(rt: string, d: DeviceEntry, s: AbortSignal, q?: Quality): Promise<DeviceConnection>;
  exterior?(id: string, s: AbortSignal): Promise<Ext>;
};
export type DevicePreviewDependencies = {
  workspaceId: string;
  logger: Logger;
  runtimeBaseUrl: string;
  adapter: DevicePreviewAdapter;
  iceServers?: (sid: string) => Promise<Ice>;
  authorize(req: DeviceRequest): Promise<void | string>;
  onAgentPreviewStarted?: (sid: string, opId: string) => Promise<void>;
  leases?: DeviceControlLeases;
  now?: () => number;
  localProxy?: Pick<LocalPreviewProxyManager, 'acquire' | 'release'>;
  tunnel?: TunnelFn;
};
type Op = {
  sid: string;
  owner: string;
  state: DevicePreview;
  abort: AbortController;
  done: Promise<void>;
  deadline: number;
  eps: Map<boolean, Ep>;
  gw?: Gw;
  quality?: Quality;
  resume?: boolean;
  shutdown?: boolean;
  shutdownErr?: string;
  timer?: ReturnType<typeof setTimeout>;
  wait?: Deferred<void>;
};

const waitAbort = (s: AbortSignal) =>
  s.aborted
    ? Promise.resolve()
    : new Promise<void>((r) => s.addEventListener('abort', () => r(), { once: true }));
const unrefTimer = (ms: number, fn: () => void) => {
  const t = setTimeout(fn, ms);
  return (t.unref?.(), t);
};
const ERR_CONN = 'Simulator preview connection failed. Check network access, then retry.';
const ERR_SHUT = 'Preview stopped, but the simulator could not be shut down.';

/** Simulator state is ephemeral, never Browser metadata or a second durable owner. */
export class DevicePreviewService {
  private readonly ops = new Map<string, Map<string, Op>>();
  private readonly serializer = new KeyedSerializer();
  private readonly extAbort = new AbortController();
  private readonly exteriors = new Map<string, Ext>();
  private readonly gens = new Map<string, number>();
  private readonly leases: DeviceControlLeases;
  private readonly local: Pick<LocalPreviewProxyManager, 'acquire' | 'release'>;
  private readonly now: () => number;
  private disposed = false;
  private remoteGen = 0;
  private remoteEnabled = false;

  constructor(private readonly deps: DevicePreviewDependencies) {
    this.leases = deps.leases ?? deviceControlLeases;
    this.now = deps.now ?? Date.now;
    this.local =
      deps.localProxy ?? new LocalPreviewProxyManager({ logger: deps.logger, now: this.now });
  }
  private key = (id: string) => `${this.deps.adapter.platform}:${this.deps.adapter.normalize(id)}`;
  private isTerminal = (op: Op) =>
    op.abort.signal.aborted || op.state.phase === 'failed' || op.state.phase === 'closed';
  private active = (op: Op) =>
    !op.abort.signal.aborted &&
    this.now() < op.deadline &&
    this.leases.owns(this.key(op.state.id), op.owner, op.state.operationId);
  private touchOp(ownerSid: string, devKey: string, op: Op) {
    let sessionOps = this.ops.get(ownerSid);
    if (!sessionOps) {
      sessionOps = new Map();
      this.ops.set(ownerSid, sessionOps);
    }
    sessionOps.delete(devKey);
    sessionOps.set(devKey, op);
  }
  private findOp(ownerSid: string, operationId?: string): Op | undefined {
    const sessionOps = this.ops.get(ownerSid);
    if (!sessionOps || sessionOps.size === 0) return undefined;
    if (operationId) {
      for (const op of sessionOps.values()) {
        if (op.state.operationId === operationId) return op;
      }
      return undefined;
    }
    let active: Op | undefined;
    let idle: Op | undefined;
    let latest: Op | undefined;
    for (const op of sessionOps.values()) {
      latest = op;
      if (!this.isTerminal(op)) active = op;
      else if (op.resume) idle = op;
    }
    return active ?? idle ?? latest;
  }
  private allOps(): Op[] {
    const out: Op[] = [];
    for (const sessionOps of this.ops.values()) {
      for (const op of sessionOps.values()) out.push(op);
    }
    return out;
  }
  controlFromAgent = (req: DeviceRequest) => this.control(req, false, undefined, undefined, true);

  async control(
    req: DeviceRequest,
    remote: boolean,
    authRemote?: () => Promise<unknown>,
    isRemoteCurrent?: () => boolean,
    fromAgent = false
  ): Promise<DeviceResponse> {
    const sid = req.sessionId;
    const ok = (x?: Partial<DeviceResponse>): DeviceResponse => ({
      sessionId: sid,
      success: true,
      ...x,
    });
    const fail = (error: DeviceResponse['error'], message?: string, preview?: DevicePreview) =>
      ({ sessionId: sid, success: false, error, message, preview }) as DeviceResponse;
    const g = (s: string) => this.gens.get(s) ?? 0;
    let ownerSid = sid;
    const reqGen = g(sid);
    let ownerGen = reqGen;
    const rGen = this.remoteGen;
    const plane = fromAgent ? undefined : remote;
    const check = () => {
      const badR =
        remote && (!this.remoteEnabled || rGen !== this.remoteGen || isRemoteCurrent?.() === false);
      if (this.disposed || badR || reqGen !== g(sid) || ownerGen !== g(ownerSid))
        throw Error('auth');
    };
    const authOk = await (async () => {
      check();
      if (remote) await (authRemote ?? (() => Promise.reject(Error('auth'))))();
      const parent = await this.deps.authorize(req);
      if (parent && parent !== ownerSid) ((ownerSid = parent), (ownerGen = g(ownerSid)));
      check();
    })().then(
      () => true,
      () => false
    );
    if (!authOk) return fail('denied', 'This session cannot control the simulator.');
    try {
      let cmd = req.command;
      let resumeOp: Op | undefined;
      const owner = JSON.stringify([this.deps.workspaceId, ownerSid]);
      const a = this.deps.adapter;
      if (cmd.action === 'list')
        return ok({
          devices: (await a.list()).map((d) => ({
            ...d,
            occupancy: this.leases.occupancy(this.key(d.id), owner),
          })),
        });
      if (cmd.action === 'exterior') {
        const readExt = a.exterior;
        if (fromAgent || !readExt) return fail('unsupported');
        const { id } = cmd;
        return await this.serializer.run('device-exterior', async () => {
          if ((check(), !(await a.list()).some((d) => d.id === id))) return fail('unavailable');
          let ext = this.exteriors.get(id);
          if (!ext) {
            ext = await readExt(
              id,
              AbortSignal.any([this.extAbort.signal, AbortSignal.timeout(30000)])
            );
            if (this.exteriors.size >= 16) this.exteriors.clear();
            this.exteriors.set(id, ext);
          }
          return (await this.deps.authorize(req), check(), ok({ exterior: ext }));
        });
      }
      if (cmd.action === 'status') {
        const op = this.findOp(ownerSid, cmd.operationId);
        const match = op && (!cmd.operationId || op.state.operationId === cmd.operationId);
        if (match && !fromAgent && !op.abort.signal.aborted) this.attachViewer(op, remote);
        if (!match || fromAgent || cmd.operationId || !op.resume)
          return ok({ preview: match ? this.snapshot(op, plane) : undefined });
        ((resumeOp = op), (cmd = { action: 'start', id: op.state.id, quality: op.quality }));
      }
      if (cmd.action === 'stop') {
        if (cmd.shutdownDevice && fromAgent)
          return fail('denied', 'Agents cannot shut down simulators or emulators.');
        const op = this.findOp(ownerSid, cmd.operationId);
        if (op?.state.operationId !== cmd.operationId) return ok({ preview: undefined });
        ((op.resume = false),
          cmd.shutdownDevice && (op.shutdown = true),
          op.abort.abort(),
          await op.done);
        const preview = this.snapshot(op, plane);
        return op.shutdownErr ? fail('failed', op.shutdownErr, preview) : ok({ preview });
      }
      const startCmd = cmd;
      const devKey = this.key(startCmd.id);
      return await this.serializer.run(`${ownerSid}:${devKey}`, async () => {
        check();
        const cur = this.ops.get(ownerSid)?.get(devKey);
        if (resumeOp && cur !== resumeOp)
          return ok({ preview: cur ? this.snapshot(cur, remote) : undefined });
        const same = cur && !cur.abort.signal.aborted && this.key(cur.state.id) === devKey;
        if (same && cur.quality === (startCmd.quality ?? cur.quality)) {
          this.touchOp(ownerSid, devKey, cur);
          if (!fromAgent) this.attachViewer(cur, remote, true);
          else await this.reportAgent(ownerSid, cur.state.operationId);
          return ok({ preview: this.snapshot(cur, plane) });
        }
        if (cur) (cur.abort.abort(), await cur.done, check());
        if (resumeOp && (!resumeOp.resume || resumeOp.state.phase === 'failed'))
          return ok({ preview: this.snapshot(resumeOp, remote) });
        const operationId = randomUUID();
        if (!this.leases.acquire(devKey, owner, operationId))
          return fail('occupied', 'Another session is controlling this simulator.');
        const abort = new AbortController();
        const op: Op = {
          sid: ownerSid,
          owner,
          quality: startCmd.quality,
          eps: new Map(),
          abort,
          done: Promise.resolve(),
          deadline: this.now() + IDLE_MS,
          state: {
            operationId,
            id: startCmd.id,
            phase: 'preparing',
            transport: remote ? 'remote' : 'local',
          },
        };
        if (fromAgent) {
          op.wait = deferred<void>();
          abort.signal.addEventListener('abort', () => op.wait?.resolve(), { once: true });
          op.timer = unrefTimer(IDLE_MS, () => abort.abort());
        } else this.attachViewer(op, remote);
        (this.touchOp(ownerSid, devKey, op), (op.done = this.run(op)));
        if (fromAgent) await this.reportAgent(ownerSid, operationId);
        return ok({ preview: this.snapshot(op, plane) });
      });
    } catch {
      return fail(
        req.command.action === 'list' ? 'environment' : 'failed',
        this.deps.adapter.environmentMessage
      );
    }
  }
  private reportAgent = (sid: string, opId: string) =>
    Promise.resolve(this.deps.onAgentPreviewStarted?.(sid, opId)).catch(() =>
      this.deps.logger.warn('Failed to publish simulator preview discovery hint.')
    );
  private startEp(op: Op, remote: boolean, ep: Ep, prev?: Ep) {
    const go = () => this.connectEndpoint(op, op.gw!, remote, ep);
    ep.done = prev ? prev.done.then(go) : go();
    void ep.done.catch(() => op.abort.abort());
  }
  private attachViewer(op: Op, remote: boolean, retry = false) {
    if (op.abort.signal.aborted) return;
    if (this.deps.adapter.platform === 'android' && op.quality === undefined)
      op.quality = remote ? 'balanced' : 'clear';
    if (op.wait)
      ((op.state.transport = remote ? 'remote' : 'local'),
        op.wait.resolve(),
        (op.wait = undefined));
    const prev = op.eps.get(remote);
    if (prev && !(retry && prev.phase === 'failed')) return;
    const ep: Ep = { phase: 'connecting', done: Promise.resolve() };
    op.eps.set(remote, ep);
    if (op.gw) this.startEp(op, remote, ep, prev);
  }
  private async connectEndpoint(op: Op, gw: Gw, remote: boolean, ep: Ep) {
    const { signal } = op.abort;
    const sessionId = op.sid as SessionId;
    const target = {
      protocol: 'http' as const,
      host: '127.0.0.1',
      port: gw.port,
      path: remote ? gw.remotePath : gw.path,
    };
    const base = { sessionId, target, visualAnnotation: false as const };
    let tunnel: ReturnType<TunnelFn> | undefined;
    let localEndpointId: string | undefined;
    const cancel = () => tunnel?.cancel('revoked');
    try {
      signal.throwIfAborted();
      if (remote) {
        const make = this.deps.tunnel ?? ((o) => new QuickTunnelSession(o));
        const { runtimeBaseUrl, logger } = this.deps;
        tunnel = make({ ...base, runtimeBaseUrl, logger, now: this.now, renewOnTraffic: false });
        signal.addEventListener('abort', cancel, { once: true });
        if (signal.aborted) cancel();
        ep.renew = () => void tunnel?.activity(true);
        ep.viewerUrl = (await tunnel.ready).viewerUrl;
      } else {
        const acquired = await this.local.acquire({ ...base, onActivity: () => this.active(op) });
        localEndpointId = acquired.endpointId;
        ep.viewerUrl = acquired.viewerUrl;
      }
      (signal.throwIfAborted(),
        (ep.phase = 'ready'),
        await (tunnel ? tunnel.closed : waitAbort(signal)));
      if (!signal.aborted) throw Error('tunnel');
    } catch {
      ((ep.phase = signal.aborted ? 'closed' : 'failed'), (ep.message = ERR_CONN));
    }
    ((ep.viewerUrl = ep.renew = undefined), signal.removeEventListener('abort', cancel));
    if (tunnel) {
      tunnel.cancel('revoked');
      const closed = await tunnel.closed;
      if (closed.cleanupFailed) throw closed.error ?? Error('cleanup');
    } else if (!remote && localEndpointId) await this.local.release(sessionId, localEndpointId);
  }
  private snapshot(op: Op, remote = op.state.transport === 'remote'): DevicePreview {
    const ep = op.eps.get(remote);
    const dead = this.isTerminal(op);
    return {
      ...op.state,
      transport: remote ? 'remote' : 'local',
      ...(op.state.phase === 'ready' && !dead
        ? { phase: ep?.phase ?? 'connecting', message: ep?.message }
        : {}),
      viewerUrl: dead ? undefined : ep?.viewerUrl,
    };
  }
  private async run(op: Op) {
    const { signal } = op.abort;
    const a = this.deps.adapter;
    const active = () => this.active(op);
    const renew = () => {
      if (!active()) return;
      ((op.deadline = this.now() + IDLE_MS), clearTimeout(op.timer));
      op.timer = unrefTimer(IDLE_MS, () => op.abort.abort());
      for (const ep of op.eps.values()) ep.renew?.();
    };
    let conn: DeviceConnection | undefined;
    let ice: Ice | undefined;
    let iceReq: Promise<Ice> | undefined;
    const fetchIce = () =>
      (iceReq ??= this.deps.iceServers!(op.sid).finally(() => (iceReq = undefined)));
    try {
      if ((op.eps.has(true) || op.state.transport === 'remote') && this.deps.iceServers)
        void fetchIce().then(
          (v) => (ice = v),
          () => {}
        );
      const [devs, rt] = await Promise.all([a.list(signal), a.prepare(signal)]);
      const dev = devs.find((d) => this.key(d.id) === this.key(op.state.id));
      if ((signal.throwIfAborted(), !dev?.available))
        throw Error('Selected simulator or its runtime is unavailable.');
      if (dev.state !== 'Booted')
        (signal.throwIfAborted(), (op.state.phase = 'booting'), await a.boot(dev.id, signal));
      (signal.throwIfAborted(), (op.state.phase = 'connecting'));
      if (op.wait) {
        const ms = a.viewerAttachTimeoutMs;
        const t =
          ms !== undefined
            ? unrefTimer(ms, () => ((op.resume = true), op.abort.abort()))
            : undefined;
        await op.wait.promise.finally(() => clearTimeout(t));
      }
      signal.throwIfAborted();
      const st = new AbortController();
      const off = () => st.abort();
      signal.addEventListener('abort', off, { once: true });
      conn = await a
        .open(rt, dev, st.signal, op.quality)
        .finally(() => signal.removeEventListener('abort', off));
      void conn.closed.then(
        (r) => (!signal.aborted && r === 'idle' && (op.resume = true), op.abort.abort()),
        () => op.abort.abort()
      );
      const iceServers = async () => {
        if (!active()) throw Error('closed');
        if (!this.deps.iceServers) return [];
        if (!ice || ice.expiresAt - this.now() < 60_000) ice = await fetchIce();
        if (!active()) throw Error('closed');
        return ice.iceServers;
      };
      op.gw = await conn.gateway({
        operationId: op.state.operationId,
        signal,
        active,
        renew,
        iceServers,
      });
      signal.throwIfAborted();
      for (const [rm, ep] of op.eps) this.startEp(op, rm, ep);
      ((op.state.phase = 'ready'), renew(), await waitAbort(signal));
    } catch (e) {
      if (!signal.aborted) {
        op.state.phase = 'failed';
        const m = e instanceof Error ? e.message : '';
        op.state.message = m.startsWith('Selected simulator') ? m : a.environmentMessage;
      }
    } finally {
      (op.abort.abort(), clearTimeout(op.timer));
      const epRes = await Promise.allSettled([
        ...[...op.eps.values()].map((e) => e.done),
        op.gw?.close(),
      ]);
      const cap = await Promise.allSettled([conn?.stop()]);
      if ([...epRes, ...cap].some((r) => r.status === 'rejected'))
        ((op.state.phase = 'failed'),
          (op.state.message = 'Simulator resource cleanup failed.'),
          (op.resume = false));
      else if (op.state.phase !== 'failed') op.state.phase = 'closed';
      if (cap.every((r) => r.status === 'fulfilled')) {
        if (op.shutdown && a.shutdown)
          await a.shutdown(op.state.id, AbortSignal.timeout(30_000)).catch((e) => {
            op.shutdownErr = (e instanceof Error && e.message) || ERR_SHUT;
          });
        this.leases.release(this.key(op.state.id), op.owner, op.state.operationId);
      }
    }
  }
  async closeSession(sid: string) {
    this.gens.set(sid, (this.gens.get(sid) ?? 0) + 1);
    const sessionOps = this.ops.get(sid);
    if (sessionOps) {
      const entries = [...sessionOps.entries()];
      for (const [, op] of entries) op.abort.abort();
      await Promise.all(entries.map(([, op]) => op.done));
      const cur = this.ops.get(sid);
      if (cur) {
        for (const [k, op] of entries) {
          if (cur.get(k) === op) cur.delete(k);
        }
        if (cur.size === 0) this.ops.delete(sid);
      }
    }
    await this.serializer.drainPrefix(`${sid}:`);
  }
  enableRemote = () => (this.remoteGen++, (this.remoteEnabled = true));
  revokeRemote() {
    ((this.remoteEnabled = false), this.remoteGen++);
    for (const op of this.allOps())
      if (op.eps.has(true) || op.state.transport === 'remote')
        ((op.resume = false), op.abort.abort());
  }
  async closeAll() {
    ((this.disposed = true), this.extAbort.abort(), this.exteriors.clear());
    const ops = this.allOps();
    for (const op of ops) op.abort.abort();
    await Promise.all(ops.map((op) => op.done));
    (await this.serializer.drain(), this.ops.clear());
  }
}
